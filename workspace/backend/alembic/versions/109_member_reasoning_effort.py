"""Per-agent reasoning effort, next to the per-agent model."""
from alembic import op

# One nullable column without a default; old application versions ignore it.
deployment_backward_compatible = True
revision = "109"
down_revision = "108"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE workspace_members ADD COLUMN IF NOT EXISTS reasoning_effort TEXT")


def downgrade():
    op.execute("ALTER TABLE workspace_members DROP COLUMN IF EXISTS reasoning_effort")
