"""Listing and removing provider sign-ins, and what ends along with them."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest
from fastapi import Depends, Request
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from spawn_server import auth, rate_limit
from spawn_server.config import get_settings
from spawn_server.db import get_session, get_sessionmaker
from spawn_server.models import AuthIdentity, PushDevice, User, WebPushSubscription
from spawn_server.routes import account_recovery, auth_providers
from spawn_server.routes import push as push_routes
from spawn_server.session_cutoff import advance_session_epoch
from tests.test_web_push import ENDPOINT, _Browser, vapid  # noqa: F401 - a fixture

PASSWORD = "passpasspass"
NEW_PASSWORD = "a-brand-new-password"
PUSH_TOKEN = "ExponentPushToken[aaaaaaaaaaaaaaaaaaaaaa]"


def _headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def _signup(client, email: str) -> tuple[str, str]:
    response = await client.post("/api/auth/signup", json={"email": email, "password": PASSWORD})
    assert response.status_code == 200, response.text
    client.cookies.clear()
    async with get_sessionmaker()() as session:
        await session.execute(
            update(User).where(User.email == email).values(email_verified_at=datetime.now(UTC))
        )
        await session.commit()
    return response.json()["user"]["id"], response.json()["access_token"]


async def _link(user_id: str, provider: str, email: str, *, verified: bool = True) -> str:
    async with get_sessionmaker()() as session:
        row = AuthIdentity(
            user_id=user_id,
            provider=provider,
            provider_user_id=f"{provider}-sub",
            email=email,
            email_verified=verified,
        )
        session.add(row)
        await session.commit()
        return row.id


async def _links() -> set[tuple[str, str]]:
    async with get_sessionmaker()() as session:
        rows = await session.scalars(select(AuthIdentity))
        return {(row.provider, row.email) for row in rows}


async def _remove(client, token: str, identity_id: str, **body: str) -> httpx.Response:
    response = await client.post(
        f"/api/auth/linked-sign-ins/{identity_id}/remove", json=body, headers=_headers(token)
    )
    client.cookies.clear()
    return response


async def _signed_in(client, token: str) -> bool:
    return (await client.get("/api/me", headers=_headers(token))).status_code == 200


async def _reset(client, user_id: str) -> dict[str, Any]:
    async with get_sessionmaker()() as session:
        user = await session.get(User, user_id)
        token = await account_recovery.issue_email_token(
            session, user, account_recovery.PURPOSE_PASSWORD_RESET, account_recovery.RESET_TTL
        )
        await session.commit()
    response = await client.post(
        "/api/auth/password-reset/confirm", json={"token": token, "new_password": NEW_PASSWORD}
    )
    assert response.status_code == 200, response.text
    client.cookies.clear()
    return response.json()


async def test_the_list_is_the_callers_own_and_never_has_the_provider_side_id(client):
    user_id, token = await _signup(client, "list@example.com")
    other_id, _ = await _signup(client, "list-other@example.com")
    assert (await client.get("/api/auth/linked-sign-ins")).status_code == 401
    empty = await client.get("/api/auth/linked-sign-ins", headers=_headers(token))
    assert empty.json() == []

    identity_id = await _link(user_id, "github", "me@example.org")
    await _link(other_id, "google", "list-other@example.com")
    listed = await client.get("/api/auth/linked-sign-ins", headers=_headers(token))
    (row,) = listed.json()
    created_at = row.pop("created_at")
    assert datetime.fromisoformat(created_at).tzinfo is not None
    assert row == {
        "id": identity_id,
        "provider": "github",
        "name": "GitHub",
        "email": "me@example.org",
        "last_login_at": None,
    }


async def test_removing_one_ends_every_session_but_the_callers(client):
    user_id, token = await _signup(client, "remove@example.com")
    first = await _link(user_id, "google", "someone@example.org")
    await _link(user_id, "github", "remove@example.com")

    removed = await _remove(client, token, first)
    assert removed.status_code == 200, removed.text
    assert "spawn_session=" in removed.headers["set-cookie"]
    assert await _links() == {("github", "remove@example.com")}
    assert not await _signed_in(client, token)
    fresh = removed.json()["access_token"]
    assert await _signed_in(client, fresh)
    assert (await _remove(client, fresh, first)).status_code == 404


async def test_a_token_due_for_renewal_does_not_replace_the_new_session(client, monkeypatch):
    user_id, _ = await _signup(client, "due@example.com")
    identity_id = await _link(user_id, "google", "due@example.com")
    now = datetime.now(UTC)
    monkeypatch.setattr(auth, "_now", lambda: now - timedelta(days=16))
    due = auth.issue_session_token(user_id)
    monkeypatch.setattr(auth, "_now", lambda: now)

    removed = await _remove(client, due, identity_id, password=PASSWORD)
    assert removed.status_code == 200, removed.text
    (cookie,) = removed.headers.get_list("set-cookie")
    token = cookie.split("spawn_session=", 1)[1].split(";", 1)[0]
    assert token == removed.json()["access_token"]
    assert await _signed_in(client, token)


async def test_somebody_elses_is_not_found_and_changes_nothing(client):
    _, token = await _signup(client, "stranger@example.com")
    owner_id, owner_token = await _signup(client, "owner@example.com")
    identity_id = await _link(owner_id, "google", "owner@example.com")
    for body in ({}, {"password": PASSWORD}):
        assert (await _remove(client, token, identity_id, **body)).status_code == 404
    assert await _links() == {("google", "owner@example.com")}
    assert await _signed_in(client, token) and await _signed_in(client, owner_token)


async def test_the_last_one_takes_the_password(client):
    user_id, token = await _signup(client, "last@example.com")
    identity_id = await _link(user_id, "google", "last@example.com")

    for body, code in (({}, "password_required"), ({"password": "nope"}, "password_incorrect")):
        refused = await _remove(client, token, identity_id, **body)
        assert refused.status_code == 403
        assert refused.json()["code"] == code
        assert "set-cookie" not in refused.headers
        assert await _signed_in(client, token)
        assert await _links() == {("google", "last@example.com")}
    required = await _remove(client, token, identity_id)
    assert "password reset" in required.json()["detail"]

    removed = await _remove(client, token, identity_id, password=PASSWORD)
    assert removed.status_code == 200, removed.text
    assert await _links() == set()


async def test_password_attempts_are_limited_per_account(client, monkeypatch):
    user_id, token = await _signup(client, "guess@example.com")
    identity_id = await _link(user_id, "google", "guess@example.com")
    monkeypatch.setattr(get_settings(), "rate_limit_enabled", True, raising=False)
    rate_limit._local_counters.clear()
    statuses = []
    for attempt in range(rate_limit.LOGIN.limit + 1):
        response = await client.post(
            f"/api/auth/linked-sign-ins/{identity_id}/remove",
            json={"password": "nope"},
            # Another address each time changes nothing.
            headers={**_headers(token), "X-Forwarded-For": f"192.0.2.{attempt}"},
        )
        statuses.append(response.status_code)
    assert statuses == [403] * rate_limit.LOGIN.limit + [429]
    assert (await _remove(client, token, identity_id, password=PASSWORD)).status_code == 429
    rate_limit._local_counters.clear()


async def test_two_removals_at_once_leave_one_sign_in(file_sqlite_client, monkeypatch):
    client = file_sqlite_client
    user_id, token = await _signup(client, "both@example.com")
    ids = [
        await _link(user_id, "google", "both@example.com"),
        await _link(user_id, "github", "both@example.com"),
    ]
    # Neither goes on before both have been let in.
    advance, arrived = auth_providers.advance_session_epoch, asyncio.Barrier(2)

    async def together(*args, **kwargs):
        await arrived.wait()
        return await advance(*args, **kwargs)

    monkeypatch.setattr(auth_providers, "advance_session_epoch", together)
    results = await asyncio.gather(*(_remove(client, token, identity_id) for identity_id in ids))
    assert sorted(result.status_code for result in results) == [200, 401]
    assert len(await _links()) == 1


async def test_a_reset_keeps_only_the_mailbox_owners_sign_ins_and_names_the_rest(client):
    user_id, token = await _signup(client, "owner@example.com")
    bystander_id, _ = await _signup(client, "bystander@example.com")
    await _link(user_id, "google", "Owner@Example.com")
    await _link(user_id, "github", "someone@example.org")
    await _link(user_id, "apple", "owner@example.com", verified=False)
    # Stored as verified before these addresses needed proof.
    await _link(user_id, "microsoft", "owner@example.com")
    async with get_sessionmaker()() as session:
        session.add(
            AuthIdentity(
                user_id=bystander_id,
                provider="github",
                provider_user_id="another",
                email="else@example.org",
                email_verified=True,
            )
        )
        await session.commit()

    body = await _reset(client, user_id)
    assert await _links() == {("google", "Owner@Example.com"), ("github", "else@example.org")}
    assert {(row["name"], row["email"]) for row in body["removed_sign_ins"]} == {
        ("GitHub", "someone@example.org"),
        ("Apple", "owner@example.com"),
        ("Microsoft", "owner@example.com"),
    }
    assert "github-sub" not in str(body)
    assert await _signed_in(client, body["access_token"])
    assert not await _signed_in(client, token)
    assert (await _reset(client, user_id))["removed_sign_ins"] == []


# ---------- sign-ins in flight ----------


@pytest.fixture
def google(monkeypatch):
    """Google sign-in, as the address and the hook the test puts in the dict."""
    monkeypatch.setenv("SPAWN_GOOGLE_CLIENT_ID", "google-client")
    monkeypatch.setenv("SPAWN_GOOGLE_CLIENT_SECRET", "google-secret")
    get_settings.cache_clear()  # type: ignore[attr-defined]
    answer: dict[str, Any] = {"email": "someone@example.org", "meanwhile": None}

    async def profile(*_args, **_kwargs):
        if answer["meanwhile"] is not None:
            await answer["meanwhile"]()
        return auth_providers.ProviderProfile("google", "google-sub", answer["email"], True)

    monkeypatch.setattr(auth_providers, "_exchange_provider_code", profile)
    yield answer
    get_settings.cache_clear()  # type: ignore[attr-defined]


async def _sign_in(client, **params: str) -> httpx.Response:
    started = await client.get("/api/auth/oauth/google/start", params=params)
    state = httpx.URL(started.headers["location"]).params["state"]
    response = await client.get(
        "/api/auth/oauth/google/callback", params={"state": state, "code": "provider-code"}
    )
    client.cookies.clear()
    return response


def _once_after_reading(monkeypatch, entities: set[type], action: Callable[[], Awaitable[Any]]):
    """Run ``action`` right after the first query for exactly these entities."""
    execute, pending = AsyncSession.execute, [action]

    async def then_act(self, statement, *args, **kwargs):
        result = await execute(self, statement, *args, **kwargs)
        if pending and getattr(statement, "is_select", False):
            if {column["entity"] for column in statement.column_descriptions} == entities:
                # Read to the end first: an open cursor is a read transaction.
                result = result.freeze()()
                await pending.pop()()
        return result

    monkeypatch.setattr(AsyncSession, "execute", then_act)
    return pending


def _ending(client, kind: str, user_id: str, token: str, identity_id: str | None = None):
    async def end() -> None:
        if kind == "reset":
            await _reset(client, user_id)
        else:
            assert identity_id is not None
            removed = await _remove(client, token, identity_id, password=PASSWORD)
            assert removed.status_code == 200, removed.text

    return end


@pytest.mark.parametrize("kind", ["remove", "reset", "reset that keeps it"])
async def test_a_returning_sign_in_overtaken_after_its_link_was_read_gets_nothing(
    file_sqlite_client, google, monkeypatch, kind
):
    client = file_sqlite_client
    user_id, token = await _signup(client, "returning@example.com")
    kept = kind == "reset that keeps it"
    google["email"] = "returning@example.com" if kept else "someone@example.org"
    identity_id = await _link(user_id, "google", google["email"])
    pending = _once_after_reading(
        monkeypatch,
        {AuthIdentity, User},
        _ending(client, kind.split()[0], user_id, token, identity_id),
    )
    late = await _sign_in(client)
    assert pending == []
    assert late.status_code == 401
    assert "spawn_session" not in late.headers.get("set-cookie", "")
    assert await _links() == ({("google", google["email"])} if kept else set())


@pytest.mark.parametrize("verified", [True, False])
async def test_a_first_sign_in_overtaken_after_its_account_was_read_gets_nothing(
    file_sqlite_client, google, monkeypatch, verified
):
    client = file_sqlite_client
    google["email"] = "by-email@example.com"
    user_id, token = await _signup(client, "by-email@example.com")
    if not verified:
        # Then the sign-in was about to retire the password.
        async with get_sessionmaker()() as session:
            await session.execute(
                update(User).where(User.id == user_id).values(email_verified_at=None)
            )
            await session.commit()
    pending = _once_after_reading(
        monkeypatch, {User}, _ending(client, "reset", user_id, token)
    )
    late = await _sign_in(client)
    assert pending == []
    assert late.status_code == 401
    assert "spawn_session" not in late.headers.get("set-cookie", "")
    assert await _links() == set()
    login = {"email": "by-email@example.com", "password": NEW_PASSWORD}
    assert (await client.post("/api/auth/login", json=login)).status_code == 200


@pytest.mark.parametrize("already_linked", [True, False])
@pytest.mark.parametrize("verified", [True, False])
async def test_a_sign_in_just_made_is_not_handed_a_later_epoch(
    file_sqlite_client, google, monkeypatch, already_linked, verified
):
    client = file_sqlite_client
    google["email"] = "just-made@example.com"
    user_id, _ = await _signup(client, "just-made@example.com")
    if already_linked:
        await _link(user_id, "google", google["email"])
    if not verified:
        async with get_sessionmaker()() as session:
            await session.execute(
                update(User).where(User.id == user_id).values(email_verified_at=None)
            )
            await session.commit()
    commit, pending = AsyncSession.commit, [True]

    async def commit_then_reset(self) -> None:
        signing_in = any(isinstance(row, AuthIdentity) for row in (*self.new, *self.dirty))
        await commit(self)
        if signing_in and pending:
            pending.clear()
            await _reset(client, user_id)

    monkeypatch.setattr(AsyncSession, "commit", commit_then_reset)
    signed_in = await _sign_in(client)
    assert pending == []
    assert signed_in.status_code == 302
    assert not await _signed_in(client, signed_in.cookies["spawn_session"])


@pytest.mark.parametrize("kind", ["remove", "reset"])
@pytest.mark.parametrize("native_apple", [False, True])
async def test_a_link_gone_while_the_provider_answers_is_not_made_again(
    client, google, monkeypatch, kind, native_apple
):
    user_id, token = await _signup(client, "answering@example.com")
    identity_id = await _link(user_id, "google", "someone@example.org")
    monkeypatch.setattr(get_settings(), "invite_only", True)
    google["meanwhile"] = _ending(client, kind, user_id, token, identity_id)
    if native_apple:
        monkeypatch.setattr(auth_providers, "_enabled_config", lambda _provider: None)
        monkeypatch.setattr(
            auth_providers,
            "apple_profile_from_identity_token",
            auth_providers._exchange_provider_code,
        )
        late = await client.post(
            "/api/auth/oauth/apple/native", json={"identity_token": "t" * 32}
        )
        assert late.status_code == 403
    else:
        late = await _sign_in(client)
        assert "invite_required" in late.headers["location"]
    assert "spawn_session" not in late.headers.get("set-cookie", "")
    assert await _links() == set()


async def test_a_native_code_from_a_removed_sign_in_is_refused(client, google):
    user_id, token = await _signup(client, "native@example.com")
    identity_id = await _link(user_id, "google", "someone@example.org")
    done = await _sign_in(client, redirect_uri="spawn://auth/oauth")
    code = httpx.URL(done.headers["location"]).params["code"]
    assert (await _remove(client, token, identity_id, password=PASSWORD)).status_code == 200
    redeemed = await client.post("/api/auth/oauth/exchange", json={"code": code})
    assert redeemed.status_code == 400


# ---------- push registrations ----------


async def _register_phone(client, token: str) -> int:
    response = await client.post(
        "/api/notifications/devices",
        json={"token": PUSH_TOKEN, "platform": "ios"},
        headers=_headers(token),
    )
    return response.status_code


async def _register_browser(client, token: str, endpoint: str = ENDPOINT) -> int:
    browser = _Browser()
    response = await client.post(
        "/api/notifications/web-push",
        json={"endpoint": endpoint, "p256dh": browser.p256dh, "auth": browser.auth},
        headers=_headers(token),
    )
    return response.status_code


async def _live_registrations(user_id: str) -> int:
    live = 0
    async with get_sessionmaker()() as session:
        for model in (PushDevice, WebPushSubscription):
            rows = await session.scalars(
                select(model).where(model.user_id == user_id, model.disabled_at.is_(None))
            )
            live += len(rows.all())
    return live


@pytest.mark.parametrize("kind", ["sign out everywhere", "remove", "reset", "adoption"])
async def test_alerts_stop_with_the_sessions_and_come_back_on_registering(
    client, google, vapid, kind  # noqa: F811 - the fixture
):
    user_id, token = await _signup(client, "alerts@example.com")
    other_id, other = await _signup(client, "alerts-other@example.com")
    identity_id = await _link(user_id, "github", "someone@example.org")
    assert await _register_phone(client, token) == 200
    assert await _register_browser(client, token) == 200
    assert await _register_browser(client, other, f"{ENDPOINT}-other") == 200
    assert await _live_registrations(user_id) == 2

    if kind == "sign out everywhere":
        ended = await client.post("/api/auth/sign-out-everywhere", headers=_headers(token))
        fresh = ended.json()["access_token"]
    elif kind == "remove":
        ended = await _remove(client, token, identity_id, password=PASSWORD)
        fresh = ended.json()["access_token"]
    elif kind == "reset":
        fresh = (await _reset(client, user_id))["access_token"]
    else:
        async with get_sessionmaker()() as session:
            await session.execute(
                update(User).where(User.id == user_id).values(email_verified_at=None)
            )
            await session.commit()
        google["email"] = "alerts@example.com"
        fresh = (await _sign_in(client)).cookies["spawn_session"]
    client.cookies.clear()

    assert await _live_registrations(user_id) == 0
    assert await _live_registrations(other_id) == 1
    assert await _register_phone(client, token) == 401
    assert await _register_browser(client, token) == 401
    assert await _live_registrations(user_id) == 0
    assert await _register_phone(client, fresh) == 200
    assert await _register_browser(client, fresh) == 200
    assert await _live_registrations(user_id) == 2


@pytest.mark.parametrize("register", [_register_phone, _register_browser])
@pytest.mark.parametrize("registered", [True, False])
async def test_a_registration_the_epoch_overtook_is_refused(
    app, client, vapid, register, registered  # noqa: F811 - the fixture
):
    user_id, token = await _signup(client, "overtaken@example.com")
    if registered:
        assert await register(client, token) == 200

    async def overtaken(request: Request, session=Depends(get_session)) -> User:
        user = await auth.current_user(request, request.headers["authorization"], session=session)
        async with get_sessionmaker()() as other:
            await advance_session_epoch(other, user.id)
            await other.commit()
        return user

    app.dependency_overrides[auth.current_user] = overtaken
    try:
        assert await register(client, token) == 401
    finally:
        del app.dependency_overrides[auth.current_user]
    assert await _live_registrations(user_id) == 0


@pytest.mark.parametrize("register", [_register_phone, _register_browser])
async def test_a_registration_that_starts_over_checks_its_session_again(
    client, vapid, monkeypatch, register  # noqa: F811 - the fixture
):
    user_id, token = await _signup(client, "collides@example.com")
    _, other = await _signup(client, "collides-other@example.com")
    assert await register(client, other) == 200
    model = PushDevice if register is _register_phone else WebPushSubscription
    real_select, rollback, lookups = push_routes.select, AsyncSession.rollback, []

    def blind_first_lookup(*args, **kwargs):
        lookups.append(args)
        statement = real_select(*args, **kwargs)
        return statement.where(model.id == "none") if len(lookups) == 1 else statement

    async def rollback_then_end(self) -> None:
        await rollback(self)
        monkeypatch.setattr(AsyncSession, "rollback", rollback)
        async with get_sessionmaker()() as session:
            await advance_session_epoch(session, user_id)
            await session.commit()

    monkeypatch.setattr(push_routes, "select", blind_first_lookup)
    monkeypatch.setattr(AsyncSession, "rollback", rollback_then_end)
    assert await register(client, token) == 401
    assert await _live_registrations(user_id) == 0
