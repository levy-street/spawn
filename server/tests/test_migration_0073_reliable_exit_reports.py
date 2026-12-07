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

MIGRATION = Path(__file__).resolve().parents[1] / "alembic/versions/0073_reliable_exit_reports.py"


def _migration():
    spec = importlib.util.spec_from_file_location("reliable_exit_reports", MIGRATION)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    return migration


def test_0073_upgrade_downgrade_keeps_every_host(tmp_path):
    path = tmp_path / "migration.db"
    env = _migration_env(f"sqlite+aiosqlite:///{path}")
    _run_python(["-m", "alembic", "upgrade", "0072"], env=env)
    user_id, host_id = str(uuid.uuid4()), str(uuid.uuid4())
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
            hosts_before = conn.execute(sa.text("SELECT * FROM hosts ORDER BY id")).all()
        _run_python(["-m", "alembic", "upgrade", "0073"], env=env)
        with engine.begin() as conn:
            hosts_after = conn.execute(sa.text("SELECT * FROM hosts ORDER BY id")).all()
            # The column is appended; an existing host reads as an older daemon.
            assert [tuple(row[:-1]) for row in hosts_after] == hosts_before
            assert [row[-1] for row in hosts_after] == [None]
        _run_python(["-m", "alembic", "downgrade", "0072"], env=env)
        with engine.begin() as conn:
            assert conn.execute(sa.text("SELECT * FROM hosts ORDER BY id")).all() == hosts_before
        columns = {c["name"] for c in sa.inspect(engine).get_columns("hosts")}
        assert "reliable_exit_reports_since" not in columns
    finally:
        engine.dispose()


def test_0073_sqlite_upgrade_only_adds_a_nullable_column():
    output = io.StringIO()
    context = MigrationContext.configure(
        url="sqlite://", opts={"as_sql": True, "output_buffer": output}
    )
    with Operations.context(context):
        _migration().upgrade()
    statements = [" ".join(sql.split()) for sql in output.getvalue().split(";") if sql.strip()]
    assert statements == ["ALTER TABLE hosts ADD COLUMN reliable_exit_reports_since DATETIME"]


def test_0073_postgres_ddl_offline():
    output = io.StringIO()
    context = MigrationContext.configure(
        url="postgresql://", opts={"as_sql": True, "output_buffer": output}
    )
    with Operations.context(context):
        migration = _migration()
        migration.upgrade()
        migration.downgrade()
    ddl = output.getvalue()
    assert "ADD COLUMN reliable_exit_reports_since TIMESTAMP WITH TIME ZONE" in ddl
    assert "DROP COLUMN reliable_exit_reports_since" in ddl
