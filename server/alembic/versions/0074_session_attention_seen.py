"""A session remembers when its owner last saw it.

Revision ID: 0074
Revises: 0073

The attention badge counted every idle window as "waiting on you", including
ones the owner had already read, so every finished chat wore a badge forever.
`sessions.attention_seen_at` records when the owner last had the window in
front of them, on any device; a window asks for attention only when it went
quiet or stopped after that. Nullable with no default, so existing rows read
as never seen and the code before this revision, which never names the
column, keeps working against it.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0074"
down_revision = "0073"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("sessions") as batch:
        batch.add_column(sa.Column("attention_seen_at", sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("sessions") as batch:
        batch.drop_column("attention_seen_at")
