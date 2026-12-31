# -*- coding: utf-8 -*-
"""Keep the ORM models and the Alembic chain in step.

This used to compare three things column by column: the models, the Alembic
files (read as source), and the InsForge bootstrap SQL in
``workspace/scripts/insforge-migration``. That comparison stopped being
possible: the bootstrap SQL was frozen at revision 015 and is leaving the
repo, many migrations add columns through small helpers a source scan cannot
follow, and migrations for tables whose models were removed stay in the chain
on purpose (production databases depend on it).

What can still be checked without a database, and is worth a failing test:
the chain is one straight line, and no model table is missing its migration.
Whether an upgrade really produces the models' columns needs PostgreSQL.
"""

from __future__ import annotations

import ast
from pathlib import Path

from alembic.config import Config
from alembic.script import ScriptDirectory

import app.models  # noqa: F401 - populate Base.metadata with every ORM table
from app.database import Base

BACKEND_DIR = Path(__file__).resolve().parents[1]
ALEMBIC_DIR = BACKEND_DIR / "alembic"


def _script() -> ScriptDirectory:
    cfg = Config()
    cfg.set_main_option("script_location", str(ALEMBIC_DIR))
    return ScriptDirectory.from_config(cfg)


def _tables_created_by_migrations() -> set[str]:
    tables: set[str] = set()
    for path in (ALEMBIC_DIR / "versions").glob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "create_table"
                and node.args
                and isinstance(node.args[0], ast.Constant)
                and isinstance(node.args[0].value, str)
            ):
                tables.add(node.args[0].value)
    return tables


def test_alembic_chain_is_linear_with_one_head():
    script = _script()
    assert len(script.get_heads()) == 1, f"expected one Alembic head, got {script.get_heads()}"
    assert len(script.get_bases()) == 1
    for revision in script.walk_revisions():
        assert not revision.is_branch_point, f"{revision.revision} has two children"
        assert not revision.is_merge_point, f"{revision.revision} merges two parents"


def test_every_model_table_has_a_migration_that_creates_it():
    missing = set(Base.metadata.tables) - _tables_created_by_migrations()
    assert not missing, f"model tables with no create_table migration: {sorted(missing)}"
