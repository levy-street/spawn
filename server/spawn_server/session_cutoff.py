"""Ends a user's open websockets when their session epoch moves.

A websocket proves its token once, when it opens. HTTP requests prove theirs
every time, so without this a password reset or "sign out everywhere" would
leave an already open socket in place for as long as it stayed connected.

Whoever moves ``users.session_epoch`` or deletes a user calls
``publish_session_cutoff`` after the commit. Every websocket that
authenticates a user session runs ``watch_session_cutoff`` and passes the task
to ``receive_with_signal_pumps``. Nothing polls: the watch subscribes first and
then reads the epoch once, which covers a cutoff that lands while the socket
is opening. A watch that stops for any other reason ends the socket as a lost
subscription, so the client comes back and proves its token again.

Daemon sockets carry host tokens, which have no epoch, and are not watched.
Nor does this end a peer connection a browser already has with a host: that
traffic never reaches the server, and removing the device is what cuts it off.
"""

from __future__ import annotations

import asyncio
import json
import logging
from contextlib import suppress

from sqlalchemy import select

from .db import get_sessionmaker
from .models import User
from .redis import get_backend

log = logging.getLogger("spawn.session.cutoff")


class SessionEndedError(Exception):
    """The session this socket was opened with is no longer valid."""


def session_cutoff_channel(user_id: str) -> str:
    return f"spawn:user:{user_id}:session-cutoff"


async def publish_session_cutoff(user_id: str, epoch: int | None) -> None:
    """End sockets opened under an epoch before ``epoch``; None ends them all."""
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
