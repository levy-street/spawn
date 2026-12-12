"""A session carries its owner's own mark.

Revision ID: 0075
Revises: 0074

The automatic attention badge (0074) says what a window did. `sessions.flag`
says what its owner thinks of it: "fine", "attention" or "urgent", set by hand
from the orb on the window in either frontend, and shown on the window, its
tab and its workspace. Nullable with no default, so existing rows read as
unmarked and the code before this revision, which never names the column,
keeps working against it.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0075"
down_revision = "0074"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("sessions") as batch:
        batch.add_column(sa.Column("flag", sa.String(16), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("sessions") as batch:
        batch.drop_column("flag")
