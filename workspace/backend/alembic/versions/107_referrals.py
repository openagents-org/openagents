"""Who invited whom through a personal invite link (openagents.org/i/<code>).

The table belongs to the hosted openagents.org layer (its model and endpoints
live on openagents-release, like the campaign tables of 044). The migration is
on develop so the revision chain stays linear; self-hosted databases get an
empty table that nothing reads or writes.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision = "107"
down_revision = "106"
branch_labels = None
depends_on = None
deployment_backward_compatible = True


def upgrade():
    # One row per invited account, written once when the new account claims the
    # code its browser carried from the link. No backfill: nothing existed before.
    op.create_table(
        "referrals",
        sa.Column("invitee_user_id", UUID(as_uuid=False), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("inviter_user_id", UUID(as_uuid=False), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        # The code as it appeared in the link: a handle or ~<public id>.
        sa.Column("code", sa.Text(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("NOW()")),
    )
    op.create_index("idx_referrals_inviter", "referrals", ["inviter_user_id"])


def downgrade():
    op.drop_index("idx_referrals_inviter", table_name="referrals")
    op.drop_table("referrals")
