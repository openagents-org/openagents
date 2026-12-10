"""Agents from other apps (ChatGPT, Grok, Claude, Meta AI) and their event subscriptions."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB, UUID

# New tables only; old application versions ignore them.
deployment_backward_compatible = True
revision = "107"
down_revision = "106"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "external_agents",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("workspace_id", UUID(as_uuid=False), sa.ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("agent_name", sa.Text(), nullable=False),
        sa.Column("app", sa.Text(), nullable=False, server_default="other"),
        sa.Column("owner_email", sa.Text(), nullable=False),
        sa.Column("link_code_hash", sa.Text(), nullable=True),
        sa.Column("link_code_expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("linked_user_id", UUID(as_uuid=False), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("linked_client_id", sa.Text(), nullable=True),
        sa.Column("linked_client_name", sa.Text(), nullable=True),
        sa.Column("linked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("webhook_url", sa.Text(), nullable=True),
        sa.Column("webhook_key", sa.Text(), nullable=True),
        sa.Column("cursors", JSONB(), nullable=False, server_default=sa.text("'{}'")),
        sa.Column("last_seen_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_delivery_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_delivery_error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("NOW()")),
        sa.UniqueConstraint("workspace_id", "agent_name", name="uq_external_agent_workspace_name"),
    )
    op.create_index("idx_external_agent_linked_user", "external_agents", ["linked_user_id"])
    op.create_table(
        "hub_event_subscriptions",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column("user_id", UUID(as_uuid=False), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("workspace_id", UUID(as_uuid=False), sa.ForeignKey("workspaces.id", ondelete="CASCADE"), nullable=False),
        sa.Column("agent_name", sa.Text(), nullable=False),
        sa.Column("event_name", sa.Text(), nullable=False),
        sa.Column("arguments", JSONB(), nullable=False, server_default=sa.text("'{}'")),
        sa.Column("url", sa.Text(), nullable=False),
        sa.Column("secret", sa.Text(), nullable=False),
        sa.Column("previous_secret", sa.Text(), nullable=True),
        sa.Column("previous_secret_until", sa.DateTime(timezone=True), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_delivery_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), server_default=sa.text("NOW()")),
    )
    op.create_index("idx_hub_event_subscriptions_agent", "hub_event_subscriptions", ["workspace_id", "agent_name"])


def downgrade():
    op.drop_index("idx_hub_event_subscriptions_agent", table_name="hub_event_subscriptions")
    op.drop_table("hub_event_subscriptions")
    op.drop_index("idx_external_agent_linked_user", table_name="external_agents")
    op.drop_table("external_agents")
