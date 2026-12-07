"""A host remembers since when its daemon reports exits reliably.

Revision ID: 0073
Revises: 0072

A daemon that registers with `reliable_exit_reports: true` delivers every
session exit it sees, whatever control connection the session started on
(daemon `exit_reports.rs`). `hosts.reliable_exit_reports_since` records the
first registration that said so without a break since; a registration that
does not say so clears it. Nullable with no default, so existing rows read
as an older daemon and the code before this revision, which never names the
column, keeps working against it.
"""

from __future__ import annotations

import sqlalchemy as sa

from alembic import op

revision = "0073"
down_revision = "0072"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "hosts",
        sa.Column("reliable_exit_reports_since", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    # SQLite batch drop rebuilds hosts; only the downgrade pays this cost.
    with op.batch_alter_table("hosts") as batch:
        batch.drop_column("reliable_exit_reports_since")
