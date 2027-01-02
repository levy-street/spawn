"""Ends a user's open websockets when their session epoch moves.

A websocket proves its token once, when it opens. HTTP requests prove theirs
every time, so without this a password reset or "sign out everywhere" would
leave an already open socket in place for as long as it stayed connected.

Whoever moves ``users.session_epoch`` does it with ``advance_session_epoch``,
which also drops what those sessions had started and not finished and stops
alerts to the phones and browsers they registered, and calls
``ws.daemon.end_user_sessions`` after the commit (account deletion, in
``routes/auth.py``, takes the same steps itself, since its hosts are gone from
the database by then). It ends two things, in this order:

1. The sockets. ``fence_sessions`` mutes every signaling socket of an earlier
   epoch at once, so no answer to an offer still in flight can reach it. Then
   ``publish_session_cutoff`` closes them: every websocket that authenticates a
   user session runs ``watch_session_cutoff`` and passes the task to
   ``receive_with_signal_pumps``. Nothing polls: the watch subscribes first and
   then reads the epoch once, which covers a cutoff that lands while the socket
   is opening. A watch that stops for any other reason ends the socket as a
   lost subscription, so the client comes back and proves its token again.
2. The peer connections, which carry terminals straight between a device and a
   host. Only the daemon can end those. It drops every one it has, and checks
   each new offer afresh, when its deny-list gains a key, so the epoch is part
   of that list as ``epoch_deny_key``: a key nobody holds, new for each epoch.
   A host that is away gets the list, and so the key, when it next registers.

Daemon sockets carry host tokens, which have no epoch, and are not closed.
Sessions and their workers are not touched.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import math
from contextlib import suppress
from datetime import UTC, datetime

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException, status
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from .config import get_settings
from .db import get_sessionmaker
from .models import (
    AuthProviderExchange,
    AuthProviderState,
    DeviceCode,
    PushDevice,
    User,
    WebPushSubscription,
)
from .redis import get_backend

log = logging.getLogger("spawn.session.cutoff")


class SessionEndedError(Exception):
    """The session this socket was opened with is no longer valid."""


async def advance_session_epoch(
    session: AsyncSession, user_id: str, *, expected: int | None = None
) -> int:
    """Move a user to the next epoch, in the caller's transaction, and return it.

    ``expected`` is the epoch the request authenticated with, for a caller whose
    only authority is its session: once that has ended, it cannot move the
    epoch again and be handed a session under the new one.

    The rows deleted here each turn into access later without asking for a
    session again. What is being started at this very moment is not here to
    delete, so each of them is also refused by its epoch when it is used or
    made: see ``require_session_epoch``, and the provider states and codes.

    Push registrations are switched off with them: nothing says which session
    made one, so a device that is still signed in registers again.
    """
    move = update(User).where(User.id == user_id)
    if expected is not None:
        move = move.where(User.session_epoch == expected)
    epoch = await session.scalar(
        move.values(session_epoch=User.session_epoch + 1)
        .returning(User.session_epoch)
        .execution_options(synchronize_session=False)
    )
    if epoch is None:
        raise _session_ended()
    now = datetime.now(UTC)
    for statement in (
        delete(AuthProviderState).where(AuthProviderState.user_id == user_id),
        delete(AuthProviderExchange).where(AuthProviderExchange.user_id == user_id),
        delete(DeviceCode).where(DeviceCode.user_id == user_id, DeviceCode.status == "approved"),
        *(
            update(registration)
            .where(registration.user_id == user_id, registration.disabled_at.is_(None))
            .values(disabled_at=now)
            for registration in (PushDevice, WebPushSubscription)
        ),
    ):
        await session.execute(statement.execution_options(synchronize_session=False))
    return int(epoch)


async def require_session_epoch(session: AsyncSession, user_id: str, epoch: int) -> None:
    """Refuse unless ``epoch`` is current, and keep it so until the commit.

    A write, so that it takes the row lock ``advance_session_epoch`` needs.
    """
    held = await session.scalar(
        update(User)
        .where(User.id == user_id, User.session_epoch == epoch)
        .values(session_epoch=User.session_epoch)
        .returning(User.id)
        .execution_options(synchronize_session=False)
    )
    if held is None:
        raise _session_ended()


def _session_ended() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED, detail="session ended; sign in again"
    )


# The lowest epoch still valid, for each user whose epoch moved while this
# process ran; infinity for a deleted one.
_valid_from: dict[str, float] = {}


def fence_sessions(user_id: str, epoch: int | None) -> None:
    """Mute signaling sockets opened under an epoch before ``epoch`` (None: all)."""
    valid_from = math.inf if epoch is None else epoch
    _valid_from[user_id] = max(valid_from, _valid_from.get(user_id, 0))


def session_is_fenced(user_id: str, epoch: int) -> bool:
    return epoch < _valid_from.get(user_id, 0)


def epoch_deny_key(user_id: str, epoch: int | None) -> str:
    """The deny-list entry that makes a daemon drop peers from earlier epochs.

    Always the same for one epoch, so a daemon that has dropped its peers for it
    does not do so again at every reconnect. Derived from the server's secret,
    so no device can hold the matching private key.
    """
    seed = hmac.new(
        get_settings().jwt_secret.encode(),
        f"spawn/epoch-deny-key/v1/{user_id}/{epoch}".encode(),
        hashlib.sha256,
    ).digest()
    public = Ed25519PrivateKey.from_private_bytes(seed).public_key().public_bytes_raw()
    return base64.urlsafe_b64encode(public).rstrip(b"=").decode()


def session_cutoff_channel(user_id: str) -> str:
    return f"spawn:user:{user_id}:session-cutoff"


async def publish_session_cutoff(user_id: str, epoch: int | None) -> None:
    """End sockets opened under an epoch before ``epoch``; None ends them all."""
    fence_sessions(user_id, epoch)
    try:
        await get_backend().publish_channel(
            session_cutoff_channel(user_id), json.dumps({"epoch": epoch}).encode()
        )
    except Exception as e:  # noqa: BLE001
        # The epoch is already committed, so no new socket or request gets in.
        log.error("session cutoff publish failed; open sockets remain: %s", e)


async def _current_epoch(user_id: str) -> int | None:
    async with get_sessionmaker()() as session:
        return await session.scalar(select(User.session_epoch).where(User.id == user_id))


async def watch_session_cutoff(user: User) -> None:
    """Raise SessionEndedError once ``user``, as read at connect, is out of date."""
    opened_epoch = int(user.session_epoch or 0)
    try:
        async with get_backend().subscribe_channel(session_cutoff_channel(user.id)) as stream:
            read = asyncio.ensure_future(_current_epoch(user.id))
            try:
                current = await asyncio.shield(read)
            except asyncio.CancelledError:
                # The socket is going away. Let the read finish: cancelling it
                # part-way would cost the pool its database connection.
                with suppress(Exception):
                    await read
                raise
            if current is None or current > opened_epoch:
                raise SessionEndedError
            async for raw in stream:
                epoch = json.loads(raw)["epoch"]
                # A socket opened with the replacement token can be here before
                # the event that ended the old ones, and stays.
                if epoch is None or epoch > opened_epoch:
                    raise SessionEndedError
    except SessionEndedError:
        raise
    except Exception as e:  # noqa: BLE001
        log.warning("session cutoff watch stopped: %s", e)
