"""Give every account a profile page at a random address, shown unless hidden."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision = "106"
down_revision = "105"
branch_labels = None
depends_on = None
deployment_backward_compatible = True


def upgrade():
    # Rows are created on demand (the first time an account's page is needed),
    # so there is no backfill for accounts in general.
    op.create_table(
        "profile_links",
        sa.Column("user_id", UUID(as_uuid=False), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("public_id", sa.String(16), nullable=False),
        sa.Column("hidden", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("NOW()")),
        sa.UniqueConstraint("public_id", name="uq_profile_links_public_id"),
    )
    # Pages are now shown by default. Accounts that already claimed a handle
    # and kept their profile private stay hidden.
    op.execute(
        """
        INSERT INTO profile_links (user_id, public_id, hidden)
        SELECT user_id, substr(md5(random()::text || user_id::text), 1, 10), NOT is_public
        FROM public_profiles
        """
    )


def downgrade():
    op.drop_table("profile_links")
