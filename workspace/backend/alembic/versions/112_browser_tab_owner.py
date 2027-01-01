"""The person a browser tab or saved sign-in belongs to."""
from alembic import op

# Two nullable columns without a default; old application versions ignore them.
deployment_backward_compatible = True
revision = "112"
down_revision = "111"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE browser_tabs ADD COLUMN IF NOT EXISTS owner_email TEXT")
    op.execute("ALTER TABLE browser_contexts ADD COLUMN IF NOT EXISTS owner_email TEXT")


def downgrade():
    op.execute("ALTER TABLE browser_tabs DROP COLUMN IF EXISTS owner_email")
    op.execute("ALTER TABLE browser_contexts DROP COLUMN IF EXISTS owner_email")
