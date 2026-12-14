"""A longer description and links to social accounts on profile pages."""
from alembic import op

# Two nullable columns without defaults; old application versions ignore them.
deployment_backward_compatible = True
revision = "108"
down_revision = "107"
branch_labels = None
depends_on = None


def upgrade():
    # IF NOT EXISTS: hosted production got these two columns by hand, ahead of
    # the promotion that carries this migration, so there this is a no-op.
    op.execute("ALTER TABLE profile_links ADD COLUMN IF NOT EXISTS about TEXT")
    op.execute("ALTER TABLE profile_links ADD COLUMN IF NOT EXISTS links JSONB")


def downgrade():
    op.execute("ALTER TABLE profile_links DROP COLUMN IF EXISTS links")
    op.execute("ALTER TABLE profile_links DROP COLUMN IF EXISTS about")
