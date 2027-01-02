"""Email/password signup, login, logout, /api/me."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence
from contextlib import suppress
from datetime import UTC, datetime

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response, status
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from .. import auth, rate_limit, schemas
from ..config import get_settings
from ..db import get_session
from ..invites import is_first_account, redeem_invite, signup_is_open
from ..models import AuthIdentity, Host, HostKeyClaim, User
from ..session_cutoff import (
    advance_session_epoch,
    epoch_deny_key,
    publish_session_cutoff,
    require_session_epoch,
)
from ..ws.broker import get_broker
from ..ws.daemon import end_user_sessions
from .account_recovery import send_verification_email

router = APIRouter(prefix="/api", tags=["auth"])
log = logging.getLogger(__name__)


def _set_session_cookie(response: Response, token: str) -> None:
    auth.set_session_cookie(response, token)


@router.post(
    "/auth/signup",
    response_model=schemas.TokenResponse,
    dependencies=[Depends(rate_limit.limiter(rate_limit.SIGNUP))],
)
async def signup(
    body: schemas.SignupRequest,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> schemas.TokenResponse:
    email = auth.normalize_email(body.email)
    existing = (
        await session.execute(select(User).where(func.lower(User.email) == email))
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="email already in use")

    # A closed deployment needs an invite, except for the very first account:
    # an empty install has nobody who could have issued one, and that account
    # becomes the owner.
    invite = None
    # Two different questions: may this signup proceed without an invite, and
    # is this the deployment's first account (which owns it). On an open
    # deployment the first is always true and the second almost never is.
    first_account = await is_first_account(session)
    if not await signup_is_open(session):
        if not body.invite:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="SPAWN D is invite only right now",
            )
        try:
            invite = await redeem_invite(session, body.invite)
        except ValueError as cause:
            # One message for every failure mode (unknown, used, expired,
            # revoked): a stranger probing codes learns nothing from the
            # difference.
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="this invite is not valid",
            ) from cause

    user = User(
        email=email,
        password_hash=auth.hash_password(body.password),
        is_admin=first_account or auth.email_is_bootstrap_admin(email),
    )
    session.add(user)
    try:
        await session.commit()
    except IntegrityError as e:
        await session.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="email already in use"
        ) from e
    await session.refresh(user)
    if invite is not None:
        invite.used_at = datetime.now(UTC)
        invite.used_by_user_id = user.id
        await session.commit()
    # Best effort: a mail outage must not block account creation, and the user
    # can request another from Settings.
    await send_verification_email(session, user)
    await session.commit()
    await session.refresh(user)
    access_token = auth.issue_access_token(user.id, user.session_epoch)
    _set_session_cookie(response, auth.issue_session_token(user.id, user.session_epoch))
    return schemas.TokenResponse(
        access_token=access_token, user=schemas.UserOut.model_validate(user)
    )


@router.post(
    "/auth/login",
    response_model=schemas.TokenResponse,
    dependencies=[Depends(rate_limit.limiter(rate_limit.LOGIN))],
)
async def login(
    body: schemas.LoginRequest,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> schemas.TokenResponse:
    email = auth.normalize_email(body.email)
    row = (
        await session.execute(select(User).where(func.lower(User.email) == email))
    ).scalar_one_or_none()
    if row is None or not auth.verify_password(body.password, row.password_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="invalid credentials")
    # Bootstrap admin from configuration so reaching the admin surface never
    # requires hand-editing rows.
    if not row.is_admin and auth.email_is_bootstrap_admin(row.email):
        row.is_admin = True
        await session.commit()
        await session.refresh(row)
    access_token = auth.issue_access_token(row.id, row.session_epoch)
    _set_session_cookie(response, auth.issue_session_token(row.id, row.session_epoch))
    return schemas.TokenResponse(
        access_token=access_token, user=schemas.UserOut.model_validate(row)
    )


@router.post("/auth/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(response: Response) -> None:
    response.delete_cookie(
        "spawn_session",
        samesite="lax",
        secure=get_settings().public_url.startswith("https://"),
    )


@router.get("/me", response_model=schemas.MeResponse)
async def me(user: User = Depends(auth.current_user)) -> schemas.MeResponse:
    return schemas.MeResponse(user=schemas.UserOut.model_validate(user))


def _fresh_session(response: Response, user_id: str, epoch: int) -> tuple[str, datetime]:
    token = auth.issue_session_token(user_id, epoch)
    expires_at = datetime.fromtimestamp(auth.decode_token(token)["exp"], UTC)
    _set_session_cookie(response, token)
    return token, expires_at


@router.post("/auth/session/renew", response_model=schemas.SessionRenewResponse)
async def renew_session(
    request: Request,
    response: Response,
    _body: schemas.EmptyRequest | None = None,
    user: User = Depends(auth.current_user),
) -> schemas.SessionRenewResponse:
    token, expires_at = _fresh_session(response, user.id, user.session_epoch)
    request.state.session_renewal_token = None
    return schemas.SessionRenewResponse(access_token=token, expires_at=expires_at)


@router.post("/auth/sign-out-everywhere", response_model=schemas.SessionTokenResponse)
async def sign_out_everywhere(
    request: Request,
    response: Response,
    background_tasks: BackgroundTasks,
    _body: schemas.EmptyRequest | None = None,
    user: User = Depends(auth.current_user),
    session: AsyncSession = Depends(get_session),
) -> schemas.SessionTokenResponse:
    epoch = await advance_session_epoch(session, user.id, expected=user.session_epoch)
    await session.commit()
    # After the response, so this device has its new token before its own sockets
    # close and redial.
    background_tasks.add_task(end_user_sessions, user.id, epoch)
    token, _expires_at = _fresh_session(response, user.id, epoch)
    request.state.session_renewal_token = None
    return schemas.SessionTokenResponse(access_token=token)


@router.post("/account/delete", status_code=status.HTTP_204_NO_CONTENT)
async def delete_account(
    body: schemas.AccountDeleteRequest,
    request: Request,
    response: Response,
    background_tasks: BackgroundTasks,
    user: User = Depends(auth.current_user),
    session: AsyncSession = Depends(get_session),
) -> None:
    """Permanently delete the signed-in account and everything it owns.

    Two-factor confirmation: the caller must retype the account email (wrong-
    account protection), and an account that was created with a password must
    present it (session theft protection). Provider-created accounts carry an
    unusable random hash no one can type, so for accounts with a linked auth
    identity the typed email alone suffices — their session came from the
    provider's own authentication.

    Host key claims are ``ondelete=RESTRICT`` precisely so that deleting a
    user can never RELEASE host identity keys as a side effect; an account
    deletion is the one deliberate act that does release them, so they are
    deleted explicitly here before the user row cascades everything else.
    Live daemon sockets for the account's hosts are closed best-effort — their
    tokens are already dead (every request re-resolves the user row).
    """

    if body.confirm_email.strip().lower() != user.email.lower():
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="confirmation email does not match this account",
        )
    password_ok = body.password is not None and auth.verify_password(
        body.password, user.password_hash
    )
    if not password_ok:
        has_identity = (
            await session.execute(
                select(func.count())
                .select_from(AuthIdentity)
                .where(AuthIdentity.user_id == user.id)
            )
        ).scalar_one() > 0
        if not has_identity or body.password is not None:
            # Password accounts must present the password; a supplied-but-wrong
            # password is rejected even for provider accounts.
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="password confirmation failed",
            )

    host_ids = (
        (await session.execute(select(Host.id).where(Host.owner_user_id == user.id)))
        .scalars()
        .all()
    )
    from ..support_log_files import get_store
    from ..support_log_retention import account_file_ids, start_file_cleanup

    # Read now: a failed file lookup below rolls back and expires the user.
    owner, session_epoch = user.id, user.session_epoch
    store = get_store(request.app)
    file_ids = await account_file_ids(session, owner) if store is not None else ()
    await session.execute(delete(HostKeyClaim).where(HostKeyClaim.owner_user_id == owner))
    await require_session_epoch(session, owner, session_epoch)
    await session.execute(delete(User).where(User.id == owner))
    await session.commit()
    background_tasks.add_task(publish_session_cutoff, owner, None)
    background_tasks.add_task(_close_daemon_sockets, owner, host_ids)

    response.delete_cookie(
        "spawn_session",
        samesite="lax",
        secure=get_settings().public_url.startswith("https://"),
    )
    if file_ids:
        background_tasks.add_task(start_file_cleanup, store, file_ids)


async def _close_daemon_sockets(owner: str, host_ids: Sequence[str]) -> None:
    # Told to drop its peers first: a daemon that is only refused keeps them.
    drop_peers = {
        "type": "host.browser_pins",
        "account_id": owner,
        "revoked_browser_keys": [epoch_deny_key(owner, None)],
    }
    for host_id in host_ids:
        try:
            daemon = get_broker().get_daemon_for_host(host_id)
            if daemon is not None:
                with suppress(Exception):
                    await asyncio.wait_for(daemon.send_text(drop_peers), timeout=1.0)
                await asyncio.wait_for(
                    daemon.websocket.close(code=4001, reason="host revoked"), timeout=1.0
                )
        except Exception:
            log.debug("Could not close daemon socket after account deletion", exc_info=True)
