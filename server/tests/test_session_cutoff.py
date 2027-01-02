"""Open websockets and peer connections end when the session behind them does."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from sqlalchemy import update

from spawn_server import auth
from spawn_server.db import get_sessionmaker
from spawn_server.models import Host, Session, User
from spawn_server.routes import account_recovery, auth_providers
from spawn_server.routes import auth as auth_routes
from spawn_server.session_cutoff import session_is_fenced
from spawn_server.ws import alerts, browser, host
from spawn_server.ws import daemon as daemon_mod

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


async def _provider_adoption(client, account: Account) -> str | None:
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
        )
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
    [_password_reset, _sign_out_everywhere, _provider_adoption, _account_deletion],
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
