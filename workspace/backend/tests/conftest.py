# -*- coding: utf-8 -*-
"""
Test fixtures for the workspace backend.

Uses SQLite in-memory database for fast isolated tests.
Registers custom compilers so PostgreSQL-specific types work with SQLite.
Uses StaticPool to share a single in-memory database across all connections.
"""

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

# Same SQLite shims the dev server installs (JSONB/UUID compilation, UTC-aware
# datetimes). The suite used to register its own partial copy, so tests ran
# against a SQLite that behaved differently from the one developers run.
from app.database import Base, SessionLocal, get_db, install_sqlite_compat  # noqa: E402

install_sqlite_compat()

# Now import the app (which loads models)
from app.main import app  # noqa: E402


# ---------------------------------------------------------------------------
# Test database setup — StaticPool ensures all connections share one DB
# ---------------------------------------------------------------------------

engine = create_engine(
    "sqlite://",
    connect_args={"check_same_thread": False},
    poolclass=StaticPool,
)


@event.listens_for(engine, "connect")
def _set_sqlite_pragma(dbapi_conn, connection_record):
    cursor = dbapi_conn.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


# Translate Postgres-specific server defaults (NOW(), gen_random_uuid()) to
# SQLite-friendly equivalents at SQL-emit time. Production uses Postgres and
# is unaffected — this only fires for the test engine. Without this, CREATE
# TABLE fails because SQLite doesn't recognize NOW().
@event.listens_for(engine, "before_cursor_execute", retval=True)
def _rewrite_pg_to_sqlite(conn, cursor, statement, parameters, context, executemany):
    if "DEFAULT NOW()" in statement:
        statement = statement.replace("DEFAULT NOW()", "DEFAULT CURRENT_TIMESTAMP")
    if "DEFAULT gen_random_uuid()" in statement:
        # SQLite has no UUID generator; Python-side default=_uuid handles INSERTs.
        statement = statement.replace("DEFAULT gen_random_uuid()", "")
    return statement, parameters


TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def override_get_db():
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


app.dependency_overrides[get_db] = override_get_db

# Background work (push fan-out, workflows, integrations, ...) opens sessions
# from the module-level SessionLocal, bypassing get_db. Every module shares
# that one sessionmaker, so rebinding it keeps them all on the test database
# instead of trying to reach a real Postgres at localhost.
SessionLocal.configure(bind=engine)


@pytest.fixture(autouse=True)
def setup_database():
    """Create all tables before each test, drop after."""
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


@pytest.fixture
def client():
    """FastAPI test client."""
    return TestClient(app)


@pytest.fixture
def db():
    """Direct database session for test setup/assertions."""
    session = TestingSessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
def workspace(client, db):
    """Create a workspace and return its details (id, slug, token)."""
    resp = client.post("/v1/workspaces", json={
        "name": "Test Workspace",
        "agent_name": "agent-alpha",
        "creator_email": "test@example.com",
    })
    assert resp.status_code == 200
    data = resp.json()["data"]
    # Most legacy workspace tests use a shared starter agent; make sharing explicit.
    from app.services.access_model import get_or_create_builtin_groups, create_grant
    everyone = get_or_create_builtin_groups(db, data['workspaceId'])['everyone']
    create_grant(db, data['workspaceId'], resource_kind='agent', resource_id='agent-alpha',
                 grantee_kind='group', grantee_id=everyone.id, rights=['act'], granted_by='test@example.com')
    db.commit()
    return {
        "id": data["workspaceId"],
        "slug": data["slug"],
        "name": "Test Workspace",
        "token": data["token"],
        "channel": data["channel"],
    }


def acting_api(workspace_id, email="test@example.com", role="owner"):
    """Yumi's in-process API client working for `email`, who is made a member
    of the workspace with `role` (default: the creator's owner role)."""
    from app.firebase_auth import config
    from app.models import User, WorkspaceMembership
    from app.services.yumi import WorkspaceApi
    if not config.WORKSPACE_SESSION_SECRET:
        config.WORKSPACE_SESSION_SECRET = "test-session-secret-at-least-32-bytes"
    db = TestingSessionLocal()
    try:
        user = db.query(User).filter(User.email == email).first()
        if user is None:
            user = User(email=email)
            db.add(user)
            db.flush()
        if not db.query(WorkspaceMembership).filter_by(workspace_id=workspace_id, user_id=user.id).first():
            db.add(WorkspaceMembership(workspace_id=workspace_id, user_id=user.id, role=role))
        db.commit()
    finally:
        db.close()
    return WorkspaceApi(workspace_id, email)


@pytest.fixture(autouse=True)
def _restore_session_secret():
    from app.firebase_auth import config
    saved = config.WORKSPACE_SESSION_SECRET
    yield
    config.WORKSPACE_SESSION_SECRET = saved


@pytest.fixture(autouse=True)
def _no_workspace_creation_limits(monkeypatch):
    """Suites create many workspaces from one test client; tests of the limits
    turn them back on explicitly (tests/test_workspace_limits.py)."""
    from app.services import workspace_limits
    monkeypatch.setattr(workspace_limits, "ANON_WORKSPACES_PER_HOUR", 0)
    monkeypatch.setattr(workspace_limits, "MAX_WORKSPACES_PER_USER", 0)
    workspace_limits._local.clear()


@pytest.fixture(autouse=True)
def _no_workflow_background_threads(monkeypatch):
    """The workflow service starts cloud agents on a daemon thread when it
    delivers a step. In the suite every session shares one SQLite connection
    (StaticPool), so that thread's session can roll back a write the test has
    not committed yet: a run that just completed reads back as still running,
    now and then. Production uses a connection per session. No test asserts on
    this thread, so it is off here."""
    from app.services import workflow
    monkeypatch.setattr(workflow, "_spawn", lambda fn, *args: None)


@pytest.fixture(autouse=True)
def _no_notification_push_thread(monkeypatch):
    """notify() hands the phone push to a daemon thread that opens its own
    session. On the suite's single shared SQLite connection that session can
    roll back what the test has flushed but not committed: a workflow that just
    completed read back as still running, now and then on a clean runner. Tests of the push itself call notify._send directly."""
    from app.services import notify
    monkeypatch.setattr(notify, "_dispatch", lambda snapshot: None)
