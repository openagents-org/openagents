"""A longer description and links to social accounts on profile pages."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

# Two nullable columns without defaults; old application versions ignore them.
deployment_backward_compatible = True
revision = "108"
down_revision = "107"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("profile_links", sa.Column("about", sa.Text(), nullable=True))
    op.add_column("profile_links", sa.Column("links", JSONB(), nullable=True))


def downgrade():
    op.drop_column("profile_links", "links")
    op.drop_column("profile_links", "about")
