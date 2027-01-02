"""Open websockets and peer connections end when the session behind them does."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest
from fastapi import BackgroundTasks, Depends, Request
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from spawn_server import auth
from spawn_server.config import get_settings
from spawn_server.db import get_session, get_sessionmaker
from spawn_server.models import (
    AuthIdentity,
    AuthProviderExchange,
    AuthProviderState,
    Host,
    Session,
    User,
)
from spawn_server.routes import account_recovery, auth_providers
from spawn_server.routes import auth as auth_routes
from spawn_server.session_cutoff import advance_session_epoch, session_is_fenced
from spawn_server.ws import alerts, browser, host
from spawn_server.ws import daemon as daemon_mod
from tests import test_device as pairing

PASSWORD = "passpasspass"
KINDS = ("browser", "host", "alerts")
SESSION_ENDED = (4011, "session ended")


class FakeWebSocket:
    def __init__(self, token: str, protocol: str) -> None:
        self.headers = {"authorization": f"Bearer {token}"}
        self.cookies: dict[str, str] = {}
        self.scope = {"subprotocols": [protocol]}
        self.sent: list[dict[str, Any]] = []
        self.closed: tuple[int, str] | None = None
        self._incoming: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def accept(self, subprotocol: str | None = None) -> None:
        pass

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed = (code, reason)

    async def receive(self) -> dict[str, Any]:
        return await self._incoming.get()

    async def send_text(self, value: str) -> None:
        self.sent.append(json.loads(value))

    def queue(self, message: dict[str, Any]) -> None:
        self._incoming.put_nowait(message)


class Account:
    """One signed-up user with a host and a session, and sockets to open."""

    def __init__(self, user_id: str, email: str, token: str) -> None:
        self.user_id, self.email, self.token = user_id, email, token
        self.host_id = self.session_id = ""
        self.open: list[tuple[FakeWebSocket, asyncio.Task[None]]] = []

    def connect(self, kind: str, token: str | None = None) -> FakeWebSocket:
        token = token or self.token
        if kind == "browser":
            ws = FakeWebSocket(token, "spawn.v3")
            handler = browser.browser_ws(ws, pty_session_id=self.session_id, token=None)
        elif kind == "host":
            ws = FakeWebSocket(token, "spawn.host.v1")
            handler = host.host_ws(ws, host_id=self.host_id, token=None, rtc_version=2)
        else:
            ws = FakeWebSocket(token, "spawn.alerts.v1")
            handler = alerts.alerts_ws(ws, token=None)
        self.open.append((ws, asyncio.create_task(handler)))
        return ws


@pytest.fixture
async def accounts(client):
    made: list[Account] = []

    async def make(email: str) -> Account:
        response = await client.post(
            "/api/auth/signup", json={"email": email, "password": PASSWORD}
        )
        assert response.status_code == 200, response.text
        client.cookies.clear()
        body = response.json()
        account = Account(body["user"]["id"], email, body["access_token"])
        async with get_sessionmaker()() as session:
            row = Host(owner_user_id=account.user_id, name="box", status="online")
            session.add(row)
            await session.flush()
            pty = Session(
                owner_user_id=account.user_id,
                host_id=row.id,
                name="shell",
                cwd="/tmp",
                status="running",
            )
            session.add(pty)
            await session.commit()
            account.host_id, account.session_id = row.id, pty.id
        made.append(account)
        return account

    yield make
    for account in made:
        for ws, task in account.open:
            ws.queue({"type": "websocket.disconnect"})
            await asyncio.wait_for(task, timeout=2)


async def _answers(ws: FakeWebSocket) -> bool:
    """Whether the handler still reads frames, which a closed one does not."""
    if ws.closed is not None:
        return False
    before = len(ws.sent)
    ws.queue({"type": "websocket.receive", "text": "not json"})
    for _ in range(200):
        if any(frame.get("type") == "error" for frame in ws.sent[before:]):
            return True
        if ws.closed is not None:
            return False
        await asyncio.sleep(0.01)
    return False


async def _closed(ws: FakeWebSocket) -> tuple[int, str] | None:
    for _ in range(200):
        if ws.closed is not None:
            break
        await asyncio.sleep(0.01)
    return ws.closed


async def _password_reset(client, account: Account) -> str | None:
    async with get_sessionmaker()() as session:
        user = await session.get(User, account.user_id)
        secret = await account_recovery.issue_email_token(
            session, user, account_recovery.PURPOSE_PASSWORD_RESET, account_recovery.RESET_TTL
        )
        await session.commit()
    response = await client.post(
        "/api/auth/password-reset/confirm",
        json={"token": secret, "new_password": "a-brand-new-password"},
    )
    assert response.status_code == 200, response.text
    return response.json()["access_token"]


async def _sign_out_everywhere(client, account: Account) -> str | None:
    response = await client.post(
        "/api/auth/sign-out-everywhere",
        headers={"Authorization": f"Bearer {account.token}"},
    )
    assert response.status_code == 200, response.text
    return response.json()["access_token"]


async def _linked_sign_in_removal(client, account: Account) -> str | None:
    async with get_sessionmaker()() as session:
        identity = AuthIdentity(
            user_id=account.user_id,
            provider="github",
            provider_user_id="github-sub",
            email=account.email,
            email_verified=True,
        )
        session.add(identity)
        await session.commit()
    response = await client.post(
        f"/api/auth/linked-sign-ins/{identity.id}/remove",
        headers={"Authorization": f"Bearer {account.token}"},
        json={"password": PASSWORD},
    )
    assert response.status_code == 200, response.text
    return response.json()["access_token"]


async def _provider_adoption(client, account: Account) -> str | None:
    tasks = BackgroundTasks()
    async with get_sessionmaker()() as session:
        user = await auth_providers._user_for_profile(
            session=session,
            profile=auth_providers.ProviderProfile(
                provider="google",
                provider_user_id="google-sub",
                email=account.email,
                email_verified=True,
            ),
            linked_user_id=None,
            background_tasks=tasks,
        )
        await tasks()
        return auth.issue_session_token(user.id, user.session_epoch)


async def _account_deletion(client, account: Account) -> str | None:
    response = await client.post(
        "/api/account/delete",
        headers={"Authorization": f"Bearer {account.token}"},
        json={"confirm_email": account.email, "password": PASSWORD},
    )
    assert response.status_code == 204, response.text
    return None


@pytest.mark.parametrize(
    "end_sessions",
    [
        _password_reset,
        _sign_out_everywhere,
        _linked_sign_in_removal,
        _provider_adoption,
        _account_deletion,
    ],
)
async def test_every_open_socket_of_that_user_closes_and_no_other(client, accounts, end_sessions):
    victim = await accounts("cutoff@example.com")
    bystander = await accounts("bystander@example.com")
    old = [victim.connect(kind) for kind in KINDS]
    others = [bystander.connect(kind) for kind in KINDS]
    for ws in (*old, *others):
        assert await _answers(ws)

    new_token = await end_sessions(client, victim)

    assert [await _closed(ws) for ws in old] == [SESSION_ENDED] * 3
    # Neither frontend treats the code as signed out: it redials, and only the
    # new socket's own token decides. The old one is refused for good.
    redialed = [victim.connect(kind) for kind in KINDS]
    assert [(await _closed(ws) or (0,))[0] for ws in redialed] == [1008] * 3
    if new_token is not None:
        fresh = [victim.connect(kind, new_token) for kind in KINDS]
        for ws in fresh:
            assert await _answers(ws)
        await asyncio.sleep(0.05)
        assert [ws.closed for ws in fresh] == [None] * 3
    await asyncio.sleep(1.0)  # past the error-frame rate limit
    for ws in others:
        assert await _answers(ws)


async def test_a_socket_on_the_new_token_survives_the_cutoff_that_follows_it(
    client, accounts, monkeypatch
):
    """The cutoff is sent after the response, so the new socket can be first."""
    account = await accounts("early@example.com")
    old = account.connect("alerts")
    assert await _answers(old)
    early: list[FakeWebSocket] = []
    end_sessions = auth_routes.end_user_sessions

    async def connect_first(user_id: str, epoch: int | None) -> None:
        early.append(account.connect("alerts", auth.issue_access_token(user_id, epoch or 0)))
        assert await _answers(early[0])
        await end_sessions(user_id, epoch)

    monkeypatch.setattr(auth_routes, "end_user_sessions", connect_first)
    await _sign_out_everywhere(client, account)

    assert await _closed(old) == SESSION_ENDED
    await asyncio.sleep(0.05)
    assert early[0].closed is None


@pytest.mark.parametrize("module, kind", [(browser, "browser"), (host, "host"), (alerts, "alerts")])
async def test_a_cutoff_while_the_socket_is_opening_is_not_missed(
    client, accounts, monkeypatch, module, kind
):
    account = await accounts("opening@example.com")
    original = module._resolve_user

    async def resolve_then_reset(websocket, token):
        user = await original(websocket, token)
        await _sign_out_everywhere(client, account)
        return user

    monkeypatch.setattr(module, "_resolve_user", resolve_then_reset)
    ws = account.connect(kind)
    assert await _closed(ws) == SESSION_ENDED


class FakeDaemon:
    """The daemon's rule for peers (`RevocationSet::absorb`, `daemon/src/run.rs`).

    It drops every peer it has when a deny-list names a key it has not seen
    since it started, and not otherwise. The server need not know the peers.
    """

    def __init__(self, account: Account) -> None:
        self.account = account
        self.denied: set[str] = set()
        self.drops = 0
        self.task: asyncio.Task[None] | None = None

    async def register(self, live_bindings: list[dict[str, Any]] | None = None) -> None:
        account = self.account
        token = auth.issue_daemon_token(account.host_id, account.user_id)
        self.ws = FakeWebSocket(token, "spawn.control.v3")
        self.task = asyncio.create_task(daemon_mod.daemon_ws(self.ws, token=None))
        self.send(
            type="register",
            host_name="box",
            os="linux",
            arch="x86_64",
            version="test",
            existing_sessions=[account.session_id],
            supports_device_connections=True,
            keeps_peers_across_reconnect=True,
            live_bindings=live_bindings or [],
        )
        await self.wait_for("registered")
        self.read()

    def send(self, **frame: Any) -> None:
        self.ws.queue({"type": "websocket.receive", "text": json.dumps(frame)})

    def frames(self, kind: str) -> list[dict[str, Any]]:
        return [frame for frame in self.ws.sent if frame["type"] == kind]

    async def wait_for(self, kind: str) -> dict[str, Any]:
        for _ in range(200):
            if self.frames(kind):
                return self.frames(kind)[-1]
            await asyncio.sleep(0.01)
        raise AssertionError(f"the daemon was never sent {kind}")

    def read(self) -> int:
        """Apply what has arrived since the last call; how often peers were dropped."""
        before = self.drops
        for frame in self.ws.sent:
            keys = set(frame.get("revoked_browser_keys") or ())
            self.drops += bool(keys - self.denied)
            self.denied |= keys
        return self.drops - before

    async def leave(self) -> None:
        self.ws.queue({"type": "websocket.disconnect"})
        assert self.task is not None
        await asyncio.wait_for(self.task, timeout=2)


@pytest.fixture
async def daemons(accounts):
    made: list[FakeDaemon] = []

    async def make(email: str) -> FakeDaemon:
        daemon = FakeDaemon(await accounts(email))
        await daemon.register()
        made.append(daemon)
        return daemon

    yield make
    for daemon in made:
        if daemon.task is not None and not daemon.task.done():
            await daemon.leave()


async def _session_status(account: Account) -> str | None:
    async with get_sessionmaker()() as session:
        row = await session.get(Session, account.session_id)
        return row.status if row is not None else None


@pytest.mark.parametrize(
    "end_sessions",
    [_password_reset, _sign_out_everywhere, _provider_adoption, _account_deletion],
)
async def test_every_peer_of_that_user_is_dropped_with_no_signaling_socket_open(
    client, daemons, end_sessions
):
    victim = await daemons("peers@example.com")
    bystander = await daemons("peers-bystander@example.com")

    await end_sessions(client, victim.account)

    assert victim.read() == 1
    assert bystander.read() == 0
    for daemon in (victim, bystander):
        assert not daemon.frames("session.kill")
    assert await _session_status(bystander.account) == "running"
    if end_sessions is _account_deletion:
        assert victim.ws.closed == (4001, "host revoked")
    else:
        assert victim.ws.closed is None
        assert await _session_status(victim.account) == "running"
        # Done once: what the daemon is told from now on changes nothing for it.
        await daemon_mod.push_browser_pins(victim.account.host_id)
        assert len(victim.frames("host.browser_pins")) == 2
        assert victim.read() == 0
    assert bystander.ws.closed is None


async def test_a_host_that_was_away_drops_its_peers_once_when_it_returns(client, daemons):
    daemon = await daemons("away@example.com")
    account = daemon.account
    metadata = {
        "scope_type": "host",
        "scope_id": account.host_id,
        "protocol": "spawn.host.ctl",
        "protocol_version": 1,
    }
    legacy = FakeWebSocket(account.token, "spawn.host.v1")
    handler = host.host_ws(legacy, host_id=account.host_id, token=None, rtc_version=1)
    account.open.append((legacy, asyncio.create_task(handler)))
    legacy.queue(
        {
            "type": "websocket.receive",
            "text": json.dumps(
                {"type": "rtc.offer", "session_id": "peer", "sdp": "v=0\r\n", **metadata}
            ),
        }
    )
    offer = await daemon.wait_for("rtc.offer")
    live = {
        "session_id": "peer",
        "binding_nonce": offer["binding_nonce"],
        "binding_generation": offer["binding_generation"],
        **metadata,
    }
    # The server holds on to this binding for a minute, so the daemon is told
    # the peer is still good when it returns; only the deny-list ends it.
    await daemon.leave()
    await _sign_out_everywhere(client, account)
    drops = daemon.drops
    await daemon.register([live])
    assert daemon.drops == drops + 1
    assert not daemon.frames("rtc.close")

    await daemon.leave()
    await daemon.register()
    assert daemon.drops == drops + 1


async def test_an_offer_in_flight_is_never_answered_even_if_the_socket_stays_open(
    client, daemons, monkeypatch
):
    async def never(_user: User) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(host, "watch_session_cutoff", never)
    daemon = await daemons("in-flight@example.com")
    account = daemon.account
    ws = FakeWebSocket(account.token, "spawn.host.v1")
    handler = host.host_ws(ws, host_id=account.host_id, token=None, rtc_version=1)
    account.open.append((ws, asyncio.create_task(handler)))
    metadata = {
        "scope_type": "host",
        "scope_id": account.host_id,
        "protocol": "spawn.host.ctl",
        "protocol_version": 1,
    }

    async def offer_and_answer(session_id: str, before_answer=None) -> bool:
        offer = {"type": "rtc.offer", "session_id": session_id, "sdp": "v=0\r\n", **metadata}
        ws.queue({"type": "websocket.receive", "text": json.dumps(offer)})
        for _ in range(200):
            offers = [o for o in daemon.frames("rtc.offer") if o["session_id"] == session_id]
            if offers:
                break
            await asyncio.sleep(0.01)
        if before_answer is not None:
            await before_answer()
        daemon.send(
            type="rtc.answer",
            session_id=session_id,
            binding_nonce=offers[0]["binding_nonce"],
            sdp="v=0\r\n",
            **metadata,
        )
        for _ in range(30):
            if any(f["type"] == "rtc.answer" and f["session_id"] == session_id for f in ws.sent):
                return True
            await asyncio.sleep(0.01)
        return False

    assert await offer_and_answer("before")

    async def reset() -> None:
        await _sign_out_everywhere(client, account)

    assert not await offer_and_answer("across", reset)
    assert ws.closed is None
    assert not await offer_and_answer("after")


async def test_a_daemon_told_of_the_new_epoch_early_cannot_be_offered_to_again(client, daemons):
    """It acts on the key once, so whoever hands it out first fences first."""
    daemon = await daemons("early-key@example.com")
    account = daemon.account
    async with get_sessionmaker()() as session:
        await session.execute(
            update(User).where(User.id == account.user_id).values(session_epoch=1)
        )
        await session.commit()
    assert not session_is_fenced(account.user_id, 0)
    await daemon_mod.push_browser_pins(account.host_id)
    assert daemon.read() == 1
    assert session_is_fenced(account.user_id, 0)
    assert not session_is_fenced(account.user_id, 1)


async def test_a_daemon_that_could_not_be_told_is_made_to_register_again(
    client, daemons, monkeypatch
):
    daemon = await daemons("untold@example.com")

    async def unreadable(_host_id: str) -> None:
        raise TimeoutError

    monkeypatch.setattr(daemon_mod, "_browser_pins_frame", unreadable)
    await _sign_out_everywhere(client, daemon.account)
    assert daemon.ws.closed is not None and daemon.ws.closed[0] == 4004


@pytest.mark.parametrize("module, kind", [(browser, "browser"), (host, "host")])
async def test_a_signaling_socket_is_muted_even_while_it_stays_open(
    client, accounts, monkeypatch, module, kind
):
    async def never(_user: User) -> None:
        await asyncio.Event().wait()

    monkeypatch.setattr(module, "watch_session_cutoff", never)
    account = await accounts("muted@example.com")
    bystander = await accounts("not-muted@example.com")
    ws, other = account.connect(kind), bystander.connect(kind)
    assert await _answers(ws) and await _answers(other)
    await asyncio.sleep(1.0)  # past the error-frame rate limit
    token = await _sign_out_everywhere(client, account)
    assert await _answers(other)
    assert not await _answers(ws)
    assert ws.closed is None
    assert await _answers(account.connect(kind, token))


@pytest.fixture
def google(monkeypatch):
    """Google sign-in, as the address and the hook the test puts in the dict."""
    monkeypatch.setenv("SPAWN_GOOGLE_CLIENT_ID", "google-client")
    monkeypatch.setenv("SPAWN_GOOGLE_CLIENT_SECRET", "google-secret")
    get_settings.cache_clear()  # type: ignore[attr-defined]
    answer: dict[str, Any] = {"email": "provider@example.com", "meanwhile": None}

    async def exchange(**_kwargs):
        if answer["meanwhile"] is not None:
            await answer["meanwhile"]()
        return auth_providers.ProviderProfile("google", "google-sub", answer["email"], True)

    monkeypatch.setattr(auth_providers, "_exchange_provider_code", exchange)
    yield answer
    get_settings.cache_clear()  # type: ignore[attr-defined]


async def _start(client, token: str | None = None, **params: str) -> str:
    started = await client.get(
        "/api/auth/oauth/google/start",
        params=params,
        headers={"Authorization": f"Bearer {token}"} if token else {},
    )
    assert started.status_code == 302, started.text
    return httpx.URL(started.headers["location"]).params["state"]


async def _callback(client, state: str) -> httpx.Response:
    """Signs out afterwards but stays the browser that started the other flows."""
    flows = {name: value for name, value in client.cookies.items() if name != "spawn_session"}
    response = await client.get(
        "/api/auth/oauth/google/callback", params={"state": state, "code": "provider-code"}
    )
    client.cookies.clear()
    client.cookies.update(flows)
    return response


async def _rows(model) -> list[Any]:
    async with get_sessionmaker()() as session:
        return list((await session.scalars(select(model))).all())


async def _put_back(row: Any) -> None:
    """The same row, committed by a request the epoch overtook."""
    values = {c.name: getattr(row, c.name) for c in row.__table__.columns}
    async with get_sessionmaker()() as session:
        session.add(type(row)(**values))
        await session.commit()


ENDINGS = [_password_reset, _sign_out_everywhere]


@pytest.mark.parametrize("end_sessions", ENDINGS)
async def test_a_provider_link_ends_with_the_session_that_started_it(
    client, accounts, google, end_sessions
):
    account = await accounts("link@example.com")
    bystander = await accounts("link-bystander@example.com")
    state = await _start(client, account.token)
    (row,) = await _rows(AuthProviderState)
    other = await _start(client, bystander.token)

    await end_sessions(client, account)
    assert [left.user_id for left in await _rows(AuthProviderState)] == [bystander.user_id]
    assert (await _callback(client, state)).status_code == 400

    await _put_back(row)
    late = await _callback(client, state)
    assert late.status_code == 401
    assert "spawn_session" not in late.headers.get("set-cookie", "")
    assert await _rows(AuthIdentity) == []

    assert (await _callback(client, other)).status_code == 302
    assert [link.user_id for link in await _rows(AuthIdentity)] == [bystander.user_id]


async def test_a_provider_link_is_refused_when_the_epoch_moves_during_it(client, accounts, google):
    account = await accounts("link-late@example.com")
    state = await _start(client, account.token)

    async def reset() -> None:
        await _password_reset(client, account)

    google["meanwhile"] = reset
    assert (await _callback(client, state)).status_code == 401
    assert await _rows(AuthIdentity) == []


async def test_a_link_just_made_is_not_handed_a_later_epoch(client, accounts, google, monkeypatch):
    account = await accounts("link-then-move@example.com")
    state = await _start(client, account.token)
    commit = AsyncSession.commit

    async def commit_then_move(self) -> None:
        linking = any(isinstance(row, AuthIdentity) for row in self.new)
        await commit(self)
        if linking:
            async with get_sessionmaker()() as other:
                await advance_session_epoch(other, account.user_id)
                await commit(other)

    monkeypatch.setattr(AsyncSession, "commit", commit_then_move)
    linked = await _callback(client, state)
    token = linked.cookies["spawn_session"]
    me = await client.get("/api/me", headers={"Authorization": f"Bearer {token}"})
    assert me.status_code == 401


async def test_a_provider_link_started_on_a_later_epoch_completes(client, accounts, google):
    account = await accounts("link-new@example.com")
    token = await _sign_out_everywhere(client, account)
    assert (await _callback(client, await _start(client, token))).status_code == 302
    assert [link.user_id for link in await _rows(AuthIdentity)] == [account.user_id]


@pytest.mark.parametrize("end_sessions", ENDINGS)
async def test_a_native_sign_in_code_ends_with_the_epoch_it_was_made_in(
    client, accounts, google, end_sessions
):
    account = await accounts("native@example.com")
    google["email"] = account.email

    async def native_code() -> str:
        done = await _callback(client, await _start(client, redirect_uri="spawn://auth/oauth"))
        return httpx.URL(done.headers["location"]).params["code"]

    async def redeem(code: str) -> httpx.Response:
        response = await client.post("/api/auth/oauth/exchange", json={"code": code})
        client.cookies.clear()
        return response

    # The first sign-in verifies the address, and so moves the epoch itself.
    account.token = (await redeem(await native_code())).json()["access_token"]
    code = await native_code()
    (row,) = [row for row in await _rows(AuthProviderExchange) if row.used_at is None]

    await end_sessions(client, account)
    assert await _rows(AuthProviderExchange) == []
    await _put_back(row)
    assert (await redeem(code)).status_code == 400
    assert (await redeem(await native_code())).status_code == 200


@pytest.fixture
def overtaken(app):
    """Every signed-in request finds its epoch moved right after it authenticated."""

    async def resolve(request: Request, session=Depends(get_session)) -> User:
        user = await auth.current_user(request, request.headers["authorization"], session=session)
        async with get_sessionmaker()() as other:
            await advance_session_epoch(other, user.id)
            await other.commit()
        return user

    def start() -> None:
        app.dependency_overrides[auth.current_user] = resolve

    yield start
    app.dependency_overrides.pop(auth.current_user, None)


@pytest.mark.parametrize(
    "path, body",
    [
        ("/api/auth/sign-out-everywhere", {}),
        ("/api/account/delete", {"confirm_email": "overtaken@example.com", "password": PASSWORD}),
    ],
)
async def test_a_request_the_epoch_overtook_ends_nothing(client, accounts, overtaken, path, body):
    account = await accounts("overtaken@example.com")
    overtaken()
    response = await client.post(
        path, json=body, headers={"Authorization": f"Bearer {account.token}"}
    )
    assert response.status_code == 401
    assert "set-cookie" not in response.headers
    (user,) = await _rows(User)
    assert user.session_epoch == 1


async def test_a_reset_does_not_land_on_an_epoch_another_request_just_reached(
    client, accounts, monkeypatch
):
    account = await accounts("two-moves@example.com")
    consume = account_recovery._consume_token
    other: list[str | None] = []

    async def overtaken_consume(session, token, purpose):
        user = await consume(session, token, purpose)
        await session.commit()
        other.append(await _sign_out_everywhere(client, account))
        return user

    monkeypatch.setattr(account_recovery, "_consume_token", overtaken_consume)
    new = await _password_reset(client, account)
    client.cookies.clear()
    statuses = [
        (await client.get("/api/me", headers={"Authorization": f"Bearer {token}"})).status_code
        for token in (account.token, other[0], new)
    ]
    assert statuses == [401, 401, 200]


@pytest.mark.parametrize("when", ["approved before", "overtaken"])
async def test_a_host_approved_by_an_ended_session_gets_no_token(client, overtaken, when):
    user_id, headers = await pairing._signup(client, "host-approval@example.com")
    device = await pairing._register_browser(client, user_id, headers)
    public_key = pairing._public_key(5)
    start = await pairing._start(client, public_key)
    review = await pairing._review(client, start, headers)
    if when == "overtaken":
        overtaken()
    approval = await pairing._approve(client, start, user_id, headers, review, device)
    assert approval.status_code == (401 if when == "overtaken" else 200), approval.text
    if when == "approved before":
        ended = await client.post("/api/auth/sign-out-everywhere", headers=headers)
        assert ended.status_code == 200
    polled = await pairing._poll(client, start, public_key)
    assert "access_token" not in polled.json()
    async with get_sessionmaker()() as session:
        assert await session.scalar(select(func.count(Host.id))) == 0


@pytest.mark.parametrize("trigger", ["reset", "sign out", "adoption"])
async def test_the_cutoff_runs_after_the_response(app, accounts, google, monkeypatch, trigger):
    account = await accounts("ordered@example.com")
    google["email"] = account.email
    events: list[str] = []

    async def cutoff(_user_id: str, _epoch: int) -> None:
        events.append("cutoff")

    for module in (account_recovery, auth_routes, auth_providers):
        monkeypatch.setattr(module, "end_user_sessions", cutoff)

    async def recording(scope, receive, send) -> None:
        async def record(message) -> None:
            await send(message)
            if message["type"] == "http.response.body" and not message.get("more_body"):
                events.append("response")

        await app(scope, receive, record)

    transport = httpx.ASGITransport(app=recording)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as http:
        if trigger == "reset":
            await _password_reset(http, account)
        elif trigger == "sign out":
            await _sign_out_everywhere(http, account)
        else:
            state = await _start(http)
            events.clear()
            assert (await _callback(http, state)).status_code == 302
    assert events == ["response", "cutoff"]


@pytest.mark.parametrize("failures, told", [(2, True), (99, False)])
async def test_the_host_lookup_is_retried_and_its_failure_is_logged(
    client, daemons, monkeypatch, caplog, failures, told
):
    daemon = await daemons("lookup@example.com")
    daemon.read()
    left = failures

    def unreliable():
        nonlocal left
        if left:
            left -= 1
            raise TimeoutError
        return get_sessionmaker()

    monkeypatch.setattr(daemon_mod, "END_SESSIONS_RETRY_SECONDS", (0, 0, 0))
    monkeypatch.setattr(daemon_mod, "get_sessionmaker", unreliable)
    await _sign_out_everywhere(client, daemon.account)
    monkeypatch.undo()
    assert bool(daemon.read()) is told
    assert ("peer connections of ended sessions were not closed" in caplog.text) is not told
