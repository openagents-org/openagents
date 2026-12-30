"""Find the last human message in a thread without scanning agent output."""
from alembic import op
import sqlalchemy as sa

deployment_backward_compatible = True
revision = "111"
down_revision = "110"
branch_labels = None
depends_on = None


def upgrade():
    with op.get_context().autocommit_block():
        op.execute("""CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_events_human_thread_ts
            ON events (network_id, target, "timestamp" DESC)
            WHERE type = 'workspace.message.posted' AND source LIKE 'human:%'""")
        valid = op.get_bind().execute(sa.text("""SELECT indisvalid AND indisready
            FROM pg_index WHERE indexrelid = to_regclass('idx_events_human_thread_ts')""")).scalar_one()
        if not valid:
            raise RuntimeError("Invalid idx_events_human_thread_ts. Drop concurrently and retry.")


def downgrade():
    with op.get_context().autocommit_block():
        op.execute("DROP INDEX CONCURRENTLY IF EXISTS idx_events_human_thread_ts")
