"""What a person does, asked once per account."""
from alembic import op

# Nullable columns without a default; old application versions ignore them.
deployment_backward_compatible = True
revision = "112"
down_revision = "111"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS occupation TEXT")
    op.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS occupation_other TEXT")


def downgrade():
    op.execute("ALTER TABLE users DROP COLUMN IF EXISTS occupation_other")
    op.execute("ALTER TABLE users DROP COLUMN IF EXISTS occupation")
