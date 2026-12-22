"""Remember accounts that answered "Not now" to the choose-a-handle prompt."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import UUID

revision = "105"
down_revision = "104"
branch_labels = None
depends_on = None
deployment_backward_compatible = True


def upgrade():
    # A separate table rather than a column on users, so the migration takes
    # no lock on that busy table.
    op.create_table(
        "profile_handle_prompts",
        sa.Column("user_id", UUID(as_uuid=False), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("dismissed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.text("NOW()")),
    )


def downgrade():
    op.drop_table("profile_handle_prompts")
