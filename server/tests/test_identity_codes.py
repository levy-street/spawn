"""One-time, audience-specific identity only. A daemon cannot link an account."""

import asyncio
import re

from sqlalchemy import delete, update

from spawn_server import auth
from spawn_server.db import get_sessionmaker
from spawn_server.models import Host, User
from spawn_server.routes import identity_codes

BASE = "/api/identity-codes"
APP = "pool.example.com"


async def principals():
    async with get_sessionmaker()() as db:
        user = User(email="dev@example.test", password_hash="unused")
        db.add(user)
        await db.flush()
        host = Host(name="dream", owner_user_id=user.id)
        db.add(host)
        await db.commit()
        return user, host


def bearer(token):
    return {"authorization": f"Bearer {token}"}


async def issue(client, kind, token, audience=APP):
    r = await client.post(f"{BASE}/{kind}", json={"audience": audience}, headers=bearer(token))
    assert r.status_code == 200, r.text
    assert r.headers["cache-control"] == "no-store"
    assert set(r.json()) == {"code", "expires_in"}
    return r.json()["code"]


async def redeem(client, code, kind="account", audience=APP):
    return await client.post(
        f"{BASE}/redeem", json={"kind": kind, "audience": audience, "code": code}
    )


async def test_host_owner_matches_account_without_disclosing_user_credentials(client):
    user, host = await principals()
    owner = auth.issue_access_token(user.id)
    machine = auth.issue_daemon_token(host.id, user.id)
    a = await issue(client, "account", owner)
    b = await issue(client, "host", machine)
    assert a.startswith("sda_") and b.startswith("sdh_")
    assert (await redeem(client, b)).status_code == 400
    assert (await redeem(client, a, "host")).status_code == 400
    assert (await redeem(client, a, audience="other.example.com")).status_code == 400
    personal = (await redeem(client, a)).json()
    server = (await redeem(client, b, "host")).json()
    subject = personal["subject"]
    assert re.fullmatch("[A-Za-z0-9_-]{43}", subject)
    assert personal == {"kind": "account", "audience": APP, "subject": subject}
    assert server == {
        "kind": "host",
        "audience": APP,
        "subject": subject,
        "host_id": host.id,
        "host_name": "dream",
    }
    assert (await redeem(client, a)).status_code == 400
    assert (await redeem(client, b, "host")).status_code == 400
    other = await issue(client, "account", owner, "other.example.com")
    assert (await redeem(client, other, audience="other.example.com")).json()["subject"] != subject
    assert (await client.get("/api/me", headers=bearer(a))).status_code == 401


async def test_concurrent_redemption_is_single_use(client):
    user, _ = await principals()
    code = await issue(client, "account", auth.issue_access_token(user.id))
    results = await asyncio.gather(redeem(client, code), redeem(client, code))
    assert sorted(r.status_code for r in results) == [200, 400]


async def test_recheck_owner_epoch_and_host_registration(client):
    user, host = await principals()
    a = await issue(client, "account", auth.issue_access_token(user.id))
    b = await issue(client, "host", auth.issue_daemon_token(host.id, user.id))
    async with get_sessionmaker()() as db:
        await db.execute(delete(Host).where(Host.id == host.id))
        await db.commit()
    assert (await redeem(client, b, "host")).status_code == 400
    async with get_sessionmaker()() as db:
        await db.execute(update(User).where(User.id == user.id).values(session_epoch=1))
        await db.commit()
    assert (await redeem(client, a)).status_code == 400


async def test_reject_untrusted_identity_or_audience_and_cross_role_grants(client):
    user, host = await principals()
    data = {"audience": APP}
    owner = bearer(auth.issue_access_token(user.id))
    daemon = bearer(auth.issue_daemon_token(host.id, user.id))
    for kind, headers in (("account", {}), ("host", {}), ("account", daemon), ("host", owner)):
        r = await client.post(f"{BASE}/{kind}", headers=headers, json=data)
        assert r.status_code == 401
    for audience in (
        "",
        "http://pool.example.com",
        "another@pool.example.com",
        "pool..example",
        "x:8080",
        "127.0.0.1",
        "a" * 1000,
    ):
        r = await client.post(f"{BASE}/account", headers=owner, json={"audience": audience})
        assert r.status_code == 422
    r = await client.post(f"{BASE}/host", headers=daemon, json={**data, "user_id": user.id})
    assert r.status_code == 422
    r = await client.post(f"{BASE}/account?token=invalid", headers=owner, json=data)
    assert r.status_code == 400


async def test_expired_account_code_is_refused(client, monkeypatch):
    user, _ = await principals()
    monkeypatch.setattr(identity_codes, "ACCOUNT_TTL", 1)
    code = await issue(client, "account", auth.issue_access_token(user.id))
    await asyncio.sleep(1.05)
    assert (await redeem(client, code)).status_code == 400


async def test_same_machine_name_two_owners_resolve_to_distinct_people(client):
    user, first = await principals()
    async with get_sessionmaker()() as db:
        other = User(email="another@example.org", password_hash="unused")
        db.add(other)
        await db.flush()
        second = Host(name=first.name, owner_user_id=other.id)
        db.add(second)
        await db.commit()
    subjects = []
    for principal, machine in [(user, first), (other, second)]:
        acct = await issue(client, "account", auth.issue_access_token(principal.id))
        code = await issue(client, "host", auth.issue_daemon_token(machine.id, principal.id))
        linked = (await redeem(client, acct)).json()
        registration = (await redeem(client, code, "host")).json()
        assert registration["subject"] == linked["subject"]
        assert registration["host_name"] == "dream"
        assert registration["host_id"] == machine.id
        subjects.append(linked["subject"])
    assert len(set(subjects)) == 2
