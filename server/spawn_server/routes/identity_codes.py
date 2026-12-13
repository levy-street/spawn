"""One-use proofs for connecting a SPAWN D account to an outside service.

A code can only give the service a stable, service-specific account identifier.
The host variant also identifies a registration belonging to that account.
Neither code is a SPAWN D credential. No outbound requests or redirects.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from .. import auth, rate_limit, schemas
from ..config import get_settings
from ..db import get_session
from ..models import Host, User
from ..redis import get_backend

router = APIRouter(prefix="/api/identity-codes", tags=["identity"])
ACCOUNT_TTL = 300
HOST_TTL = 60


def _scope(request: Request, response: Response) -> None:
    # JSON POST only, never accept a bearer value or a code from a URL.
    response.headers["Cache-Control"] = "no-store"
    if (
        request.query_params
        or request.headers.get("content-type", "").split(";")[0].strip().lower()
        != "application/json"
    ):
        raise HTTPException(400, "Use a JSON request body without query parameters.")


def _key(kind: str, audience: str, code: str) -> str:
    digest = hashlib.sha256(f"{kind}\0{audience}\0{code}".encode()).hexdigest()
    return f"spawn:identity-code:v1:{digest}"


def _subject(audience: str, user_id: str) -> str:
    # A different pseudonym per destination. A host and its owner agree
    # without sending the destination an email, internal user id or token.
    digest = hmac.digest(
        get_settings().jwt_secret.encode(),
        f"SPAWN-EXTERNAL-SUBJECT-V1\0{audience}\0{user_id}".encode(),
        "sha256",
    )
    return base64.urlsafe_b64encode(digest).decode().rstrip("=")


async def _issue(
    kind: Literal["account", "host"], audience: str, user: User, host: Host | None = None
) -> schemas.IdentityCodeOut:
    code = ("sda_" if kind == "account" else "sdh_") + secrets.token_urlsafe(24)
    ttl = ACCOUNT_TTL if kind == "account" else HOST_TTL
    record = json.dumps(
        {"owner": user.id, "epoch": user.session_epoch, "host": host.id if host else None}
    ).encode()
    await get_backend().set_ephemeral(_key(kind, audience, code), record, ttl_seconds=ttl)
    return schemas.IdentityCodeOut(code=code, expires_in=ttl)


@router.post(
    "/account",
    dependencies=[Depends(_scope), Depends(rate_limit.limiter(rate_limit.IDENTITY_ACCOUNT))],
)
async def account_code(
    body: schemas.IdentityCodeIn, user: User = Depends(auth.verified_user)
) -> schemas.IdentityCodeOut:
    return await _issue("account", body.audience, user)


@router.post(
    "/host",
    dependencies=[Depends(_scope), Depends(rate_limit.limiter(rate_limit.IDENTITY_HOST))],
)
async def host_code(
    body: schemas.IdentityCodeIn,
    host: Host = Depends(auth.daemon_principal),
    session: AsyncSession = Depends(get_session),
) -> schemas.IdentityCodeOut:
    user = await session.get(User, host.owner_user_id)
    if user is None:
        raise HTTPException(401, "Host is no longer registered.")
    return await _issue("host", body.audience, user, host)


@router.post(
    "/redeem",
    dependencies=[Depends(_scope), Depends(rate_limit.limiter(rate_limit.IDENTITY_EXCHANGE))],
    response_model_exclude_none=True,
)
async def redeem(
    body: schemas.IdentityCodeRedeem, session: AsyncSession = Depends(get_session)
) -> schemas.IdentityOut:
    key = _key(body.kind, body.audience, body.code)
    backend = get_backend()
    rejected = HTTPException(400, "Invalid, expired or already used code.")
    stored = await backend.get_ephemeral(key)
    # Atomic comparison and deletion also fences two concurrent redeemers.
    if not stored or not await backend.delete_ephemeral_if(key, stored):
        raise rejected
    record = json.loads(stored)
    user = await session.get(User, record["owner"])
    if user is None or user.session_epoch != record["epoch"]:
        raise rejected
    subject = _subject(body.audience, user.id)
    if body.kind == "account":
        return schemas.IdentityOut(kind="account", audience=body.audience, subject=subject)
    host = await session.get(Host, record["host"])
    if host is None or host.owner_user_id != user.id:
        raise rejected
    return schemas.IdentityOut(
        kind="host", audience=body.audience, subject=subject, host_id=host.id, host_name=host.name
    )
