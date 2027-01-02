"""Open websockets end when the session they were opened with does."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from spawn_server import auth
from spawn_server.db import get_sessionmaker
from spawn_server.models import Host, Session, User
from spawn_server.routes import account_recovery, auth_providers
from spawn_server.routes import auth as auth_routes
from spawn_server.ws import alerts, browser, host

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
    publish = auth_routes.publish_session_cutoff

    async def connect_first(user_id: str, epoch: int | None) -> None:
        early.append(account.connect("alerts", auth.issue_access_token(user_id, epoch or 0)))
        assert await _answers(early[0])
        await publish(user_id, epoch)

    monkeypatch.setattr(auth_routes, "publish_session_cutoff", connect_first)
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
