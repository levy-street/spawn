"""Additive SQLite round trip and PostgreSQL DDL without any network service."""

from __future__ import annotations

import importlib.util
import io
import uuid
from datetime import UTC, datetime
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from tests.test_migrations import _migration_env, _run_python

MIGRATION = Path(__file__).resolve().parents[1] / "alembic/versions/0075_session_flag.py"


def _migration():
    spec = importlib.util.spec_from_file_location("session_flag", MIGRATION)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    return migration


def test_0075_upgrade_downgrade_keeps_every_session(tmp_path):
    path = tmp_path / "migration.db"
    env = _migration_env(f"sqlite+aiosqlite:///{path}")
    _run_python(["-m", "alembic", "upgrade", "0074"], env=env)
    user_id, host_id, session_id = (str(uuid.uuid4()) for _ in range(3))
    now = datetime.now(UTC)
    engine = sa.create_engine(f"sqlite:///{path}")
    try:
        with engine.begin() as conn:
            conn.execute(
                sa.text(
                    "INSERT INTO users (id,email,password_hash,created_at) "
                    "VALUES (:id,:email,'unused',:now)"
                ),
                dict(id=user_id, email=uuid.uuid4().hex, now=now),
            )
            conn.execute(
                sa.text(
                    "INSERT INTO hosts (id,owner_user_id,name,created_at) "
                    "VALUES (:id,:owner,'kept',:now)"
                ),
                dict(id=host_id, owner=user_id, now=now),
            )
            conn.execute(
                sa.text(
                    "INSERT INTO sessions (id,owner_user_id,host_id,cwd,status,started_at) "
                    "VALUES (:id,:owner,:host,'/repo','running',:now)"
                ),
                dict(id=session_id, owner=user_id, host=host_id, now=now),
            )
            before = conn.execute(sa.text("SELECT * FROM sessions ORDER BY id")).all()
        _run_python(["-m", "alembic", "upgrade", "0075"], env=env)
        with engine.begin() as conn:
            after = conn.execute(sa.text("SELECT * FROM sessions ORDER BY id")).all()
            # The column is appended; an existing window reads as unmarked.
            assert [tuple(row[:-1]) for row in after] == before
            assert [row[-1] for row in after] == [None]
        _run_python(["-m", "alembic", "downgrade", "0074"], env=env)
        with engine.begin() as conn:
            assert conn.execute(sa.text("SELECT * FROM sessions ORDER BY id")).all() == before
        columns = {c["name"] for c in sa.inspect(engine).get_columns("sessions")}
        assert "flag" not in columns
    finally:
        engine.dispose()


def test_0075_postgres_ddl_offline():
    output = io.StringIO()
    context = MigrationContext.configure(
        url="postgresql://", opts={"as_sql": True, "output_buffer": output}
    )
    with Operations.context(context):
        migration = _migration()
        migration.upgrade()
        migration.downgrade()
    ddl = output.getvalue()
    assert "ADD COLUMN flag VARCHAR(16)" in ddl
    assert "DROP COLUMN flag" in ddl
