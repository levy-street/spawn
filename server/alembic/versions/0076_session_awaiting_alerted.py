"""A session remembers when it last said it was waiting for you.

Revision ID: 0076
Revises: 0075

"is waiting for you" fired whenever an agent printed anything and then went
quiet. An idle agent still prints (Claude Code's recap minutes after a reply,
a background job landing, a redraw), so a window nobody had touched kept
raising it. `sessions.awaiting_alerted_at` records the last one; the next is
due only after the owner has typed since. Nullable with no default, so
existing rows read as never alerted and the code before this revision, which
never names the column, keeps working against it.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0076"
down_revision = "0075"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("sessions") as batch:
        batch.add_column(
            sa.Column("awaiting_alerted_at", sa.DateTime(timezone=True), nullable=True)
        )


def downgrade() -> None:
    with op.batch_alter_table("sessions") as batch:
        batch.drop_column("awaiting_alerted_at")
