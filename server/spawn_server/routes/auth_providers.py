"""External OAuth provider sign-in for human Spawn accounts."""

from __future__ import annotations

import base64
import hashlib
import secrets
import string
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal
from urllib.parse import urlencode, urlparse

import httpx
from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
    status,
)
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from .. import auth, invites, rate_limit, schemas
from ..apple_identity import (
    APPLE_AUTHORIZATION_ENDPOINT,
    APPLE_TOKEN_ENDPOINT,
    AppleIdentityError,
    apple_client_secret,
    apple_is_configured,
    verify_apple_identity_token,
)
from ..config import Settings, get_settings
from ..db import get_session
from ..models import AuthIdentity, AuthProviderExchange, AuthProviderState, User
from ..session_cutoff import advance_session_epoch, require_session_epoch
from ..ws.daemon import end_user_sessions

ProviderId = Literal["google", "microsoft", "github", "apple"]

router = APIRouter(prefix="/api/auth", tags=["auth"])


@dataclass(frozen=True)
class AuthProviderDefinition:
    id: ProviderId
    name: str
    authorization_endpoint: str
    token_endpoint: str
    scopes: tuple[str, ...]
    userinfo_endpoint: str | None = None


@dataclass(frozen=True)
class AuthProviderConfig:
    definition: AuthProviderDefinition
    client_id: str
    client_secret: str


@dataclass(frozen=True)
class ProviderProfile:
    provider: ProviderId
    provider_user_id: str
    email: str
    email_verified: bool


PROVIDER_DEFINITIONS: dict[ProviderId, AuthProviderDefinition] = {
    "google": AuthProviderDefinition(
        id="google",
        name="Google",
        authorization_endpoint="https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint="https://oauth2.googleapis.com/token",
        userinfo_endpoint="https://openidconnect.googleapis.com/v1/userinfo",
        scopes=("openid", "email", "profile"),
    ),
    "microsoft": AuthProviderDefinition(
        id="microsoft",
        name="Microsoft",
        authorization_endpoint="https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
        token_endpoint="https://login.microsoftonline.com/common/oauth2/v2.0/token",
        userinfo_endpoint="https://graph.microsoft.com/oidc/userinfo",
        scopes=("openid", "email", "profile"),
    ),
    "github": AuthProviderDefinition(
        id="github",
        name="GitHub",
        authorization_endpoint="https://github.com/login/oauth/authorize",
        token_endpoint="https://github.com/login/oauth/access_token",
        scopes=("read:user", "user:email"),
    ),
    "apple": AuthProviderDefinition(
        id="apple",
        name="Apple",
        authorization_endpoint=APPLE_AUTHORIZATION_ENDPOINT,
        token_endpoint=APPLE_TOKEN_ENDPOINT,
        # Email only. Apple will also hand over the account holder's name, but
        # only on a first authorization and never again, and there is nowhere to
        # put it — `User` carries an email and nothing else. Asking for data
        # that is immediately discarded is a consent prompt charging the user
        # for nothing.
        #
        # Asking for any scope at all obliges Apple to POST the callback back as
        # a form, which is why there is a POST route below as well as a GET.
        scopes=("email",),
    ),
}


def _now() -> datetime:
    return datetime.now(UTC)


def _aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value


def _hash_state(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


_PKCE_ALPHABET = set(string.ascii_letters + string.digits + "-._~")


def _clean_code_challenge(challenge: str | None, method: str | None) -> str | None:
    """Validate a PKCE challenge from `/oauth/{provider}/start`.

    Only S256 is accepted. `plain` would make the challenge and the verifier
    the same string, so anyone who saw the redirect could redeem the code — the
    thing this exists to prevent.
    """
    if not challenge:
        return None
    if (method or "S256") != "S256":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="only the S256 code challenge method is supported",
        )
    if not (43 <= len(challenge) <= 128) or set(challenge) - _PKCE_ALPHABET:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="code_challenge is malformed",
        )
    return challenge


def _s256(value: str) -> str:
    digest = hashlib.sha256(value.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _pkce_matches(challenge: str, verifier: str) -> bool:
    return secrets.compare_digest(_s256(verifier), challenge)


def _public_url(path: str = "") -> str:
    return f"{get_settings().public_url.rstrip('/')}{path}"


def _web_url(path: str = "") -> str:
    """Where a browser should be sent. Falls back to the API origin."""
    settings = get_settings()
    base = (settings.web_url or settings.public_url).rstrip("/")
    return f"{base}{path}"


class InviteRequired(Exception):
    """A provider sign-in that would create an account on a closed deployment.

    Carried out of `_user_for_profile` as an exception rather than an HTTP
    error because the right answer depends on who is asking. An API client
    wants a 403; a browser mid-redirect wants a page that explains itself and
    offers somewhere to type the code. Returning JSON to the browser — which is
    what raising here used to do — ends the flow on a wall of `{"detail": …}`.
    """

    def __init__(self, provider: str, reason: str) -> None:
        super().__init__(reason)
        self.provider = provider
        self.reason = reason


def _provider_credentials(
    provider: ProviderId,
    settings: Settings,
) -> tuple[str | None, str | None]:
    if provider == "google":
        return settings.google_client_id, settings.google_client_secret
    if provider == "microsoft":
        return settings.microsoft_client_id, settings.microsoft_client_secret
    if provider == "apple":
        # Apple's "secret" is a JWT this server signs, so it is minted on demand
        # rather than configured; a key that cannot sign disables the provider
        # instead of failing every sign-in at the token endpoint.
        if not apple_is_configured(settings):
            return None, None
        try:
            return settings.apple_client_id, apple_client_secret(settings)
        except AppleIdentityError:
            return None, None
    return settings.github_client_id, settings.github_client_secret


def enabled_provider_configs(settings: Settings | None = None) -> list[AuthProviderConfig]:
    settings = settings or get_settings()
    configs: list[AuthProviderConfig] = []
    for provider_id, definition in PROVIDER_DEFINITIONS.items():
        client_id, client_secret = _provider_credentials(provider_id, settings)
        if client_id and client_secret:
            configs.append(
                AuthProviderConfig(
                    definition=definition,
                    client_id=client_id,
                    client_secret=client_secret,
                )
            )
    return configs


def enabled_provider_summaries(settings: Settings | None = None) -> list[schemas.AuthProviderOut]:
    return [
        schemas.AuthProviderOut(id=config.definition.id, name=config.definition.name)
        for config in enabled_provider_configs(settings)
    ]


def _enabled_config(provider: str) -> AuthProviderConfig:
    if provider not in PROVIDER_DEFINITIONS:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="unknown auth provider")
    for config in enabled_provider_configs():
        if config.definition.id == provider:
            return config
    raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="auth provider is not enabled")


def _clean_return_to(return_to: str | None) -> str:
    if not return_to:
        return "/"
    parsed = urlparse(return_to)
    if parsed.scheme or parsed.netloc or not return_to.startswith("/") or return_to.startswith("//"):
        return "/"
    if len(return_to) > 2048:
        return "/"
    return return_to


def _provider_redirect_uri(provider: ProviderId) -> str:
    return _public_url(f"/api/auth/oauth/{provider}/callback")


def _native_redirect_uri(redirect_uri: str | None) -> str | None:
    """The app's own redirect target, or None when this is an ordinary web flow.

    Matching is exact against the configured allow-list. A prefix or host rule
    would let anything that claims the scheme collect codes meant for the real
    app, which is the whole reason the code is single-use and short-lived.
    """
    if not redirect_uri:
        return None
    allowed = get_settings().oauth_native_redirect_uri_list
    if redirect_uri not in allowed:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="redirect_uri is not an allowed native redirect",
        )
    return redirect_uri


def _is_native_redirect(return_to: str) -> bool:
    return return_to in get_settings().oauth_native_redirect_uri_list


def _with_epoch(secret: str, epoch: int) -> str:
    """Bind a one-time secret to a session epoch.

    Only the hash of the whole value is stored, so the epoch cannot be changed.
    """
    return f"{secret}.{epoch}"


def _epoch_of(secret: str) -> int:
    """Read it back. None at all means 0, as it does in a session token."""
    _, bound, epoch = secret.rpartition(".")
    return int(epoch) if bound else 0


_FLOW_COOKIE_PREFIX = "spawn_oauth_"
# Per provider. Starting one more drops the oldest.
_MAX_FLOW_COOKIES = 8


def _flow_cookie_name(state: str) -> str:
    """One name per flow, so flows side by side do not overwrite each other."""
    return f"{_FLOW_COOKIE_PREFIX}{_hash_state(state)[:16]}"


def _flow_cookie_attributes(provider: ProviderId) -> dict[str, Any]:
    """Apple answers with a cross-site POST, which only SameSite=None is sent
    with, and browsers take that only with Secure. Plain http other than
    localhost therefore cannot carry it; Apple accepts no such callback anyway.

    The path covers the callback and, so that it can count them, the start.
    """
    apple = provider == "apple"
    return {
        "path": f"/api/auth/oauth/{provider}",
        "httponly": True,
        "samesite": "none" if apple else "lax",
        "secure": apple or get_settings().public_url.startswith("https://"),
    }


def _require_starting_browser(cookies: dict[str, str], state: str) -> None:
    """Let a callback finish only in the browser that `start` answered.

    The state carries the hash of a secret that only that browser was given.
    Nothing is read or written here, so a refusal leaves the flow usable.
    """
    secret = cookies.get(_flow_cookie_name(state), "")
    expected = state.partition(".")[0]
    if not secrets.compare_digest(_s256(secret).encode(), expected.encode("utf-8")):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "this sign-in was not started in this browser, or it took too long; "
                "go back to SPAWN D and start sign-in again"
            ),
        )


async def _issue_exchange_code(
    *, session: AsyncSession, user: User, code_challenge: str | None = None
) -> str:
    code = _with_epoch(secrets.token_urlsafe(32), user.session_epoch)
    settings = get_settings()
    session.add(
        AuthProviderExchange(
            code_hash=_hash_state(code),
            code_challenge=code_challenge,
            user_id=user.id,
            expires_at=_now() + timedelta(seconds=settings.oauth_exchange_ttl_seconds),
            created_at=_now(),
        )
    )
    await session.commit()
    return code


def _email_from_body(body: dict[str, Any], *keys: str) -> str:
    for key in keys:
        value = body.get(key)
        if isinstance(value, str) and "@" in value:
            return auth.normalize_email(value)
    return ""


def _str_claim(body: dict[str, Any], *keys: str) -> str:
    for key in keys:
        value = body.get(key)
        if value is not None:
            text = str(value).strip()
            if text:
                return text
    return ""


class ProviderAuthError(Exception):
    def __init__(self, message: str, status_code: int = status.HTTP_400_BAD_REQUEST) -> None:
        super().__init__(message)
        self.status_code = status_code


async def _exchange_provider_code(
    *,
    config: AuthProviderConfig,
    code: str,
) -> ProviderProfile:
    async with httpx.AsyncClient(timeout=10) as client:
        token_response = await client.post(
            config.definition.token_endpoint,
            data={
                "grant_type": "authorization_code",
                "client_id": config.client_id,
                "client_secret": config.client_secret,
                "code": code,
                "redirect_uri": _provider_redirect_uri(config.definition.id),
            },
            headers={"Accept": "application/json"},
        )
        if token_response.status_code >= 400:
            raise ProviderAuthError(
                f"{config.definition.name} rejected the authorization code",
                status.HTTP_502_BAD_GATEWAY,
            )
        token_body = token_response.json()
        if config.definition.id == "apple":
            return await _apple_profile(client, token_body)
        access_token = token_body.get("access_token")
        if not isinstance(access_token, str) or not access_token:
            raise ProviderAuthError(
                f"{config.definition.name} did not return an access token",
                status.HTTP_502_BAD_GATEWAY,
            )
        if config.definition.id == "github":
            return await _github_profile(client, access_token)
        return await _oidc_profile(client, config.definition, access_token)


async def _apple_profile(
    client: httpx.AsyncClient,
    token_body: dict[str, Any],
) -> ProviderProfile:
    """Read the account out of Apple's id_token; there is no userinfo endpoint."""
    id_token = token_body.get("id_token")
    if not isinstance(id_token, str) or not id_token:
        raise ProviderAuthError(
            "Apple did not return an identity token",
            status.HTTP_502_BAD_GATEWAY,
        )
    return await apple_profile_from_identity_token(id_token, client=client)


async def apple_profile_from_identity_token(
    id_token: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> ProviderProfile:
    """Verify an Apple id_token — from either the web callback or the app.

    The email is deliberately allowed to be missing. Apple releases it only on
    the first authorization for a given Apple ID; every sign-in after that
    carries `sub` alone. Demanding an email here is the standard way this
    provider ends up working exactly once per user, so the absent case is
    resolved later against the identity already on file.
    """
    try:
        identity = await verify_apple_identity_token(
            id_token,
            settings=get_settings(),
            client=client,
        )
    except AppleIdentityError as e:
        raise ProviderAuthError(str(e), status.HTTP_401_UNAUTHORIZED) from e

    email = auth.normalize_email(identity.email) if identity.email else ""
    return ProviderProfile(
        provider="apple",
        provider_user_id=identity.subject,
        email=email,
        email_verified=bool(email) and identity.email_verified,
    )


async def _oidc_profile(
    client: httpx.AsyncClient,
    definition: AuthProviderDefinition,
    access_token: str,
) -> ProviderProfile:
    if definition.userinfo_endpoint is None:
        raise ProviderAuthError("provider is missing userinfo configuration")
    response = await client.get(
        definition.userinfo_endpoint,
        headers={"Authorization": f"Bearer {access_token}", "Accept": "application/json"},
    )
    if response.status_code >= 400:
        raise ProviderAuthError(
            f"{definition.name} user info lookup failed",
            status.HTTP_502_BAD_GATEWAY,
        )
    body = response.json()
    provider_user_id = _str_claim(body, "sub", "oid", "id")
    if not provider_user_id:
        raise ProviderAuthError(f"{definition.name} did not return an account id")

    email = _email_from_body(body, "email")
    email_verified = body.get("email_verified") is True or body.get("email_verified") == "true"
    if definition.id == "microsoft":
        # The `email` claim is a directory attribute any tenant administrator
        # can set to someone else's address. `xms_edov` is Microsoft's statement
        # that the domain's owner was verified; without it, or an explicit
        # `email_verified`, the address proves nothing.
        email_verified = email_verified or str(body.get("xms_edov")).lower() in {"true", "1"}

        if not email or not email_verified:
            # Someone already linked signs in by `sub`; a first sign-in is
            # refused for having no email, in `_user_for_profile`.
            return ProviderProfile(definition.id, provider_user_id, email="", email_verified=False)

    if not email or not email_verified:
        raise ProviderAuthError(f"{definition.name} did not return a verified email")
    return ProviderProfile(
        provider=definition.id,
        provider_user_id=provider_user_id,
        email=email,
        email_verified=True,
    )


async def _github_profile(client: httpx.AsyncClient, access_token: str) -> ProviderProfile:
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    user_response = await client.get("https://api.github.com/user", headers=headers)
    if user_response.status_code >= 400:
        raise ProviderAuthError("GitHub user lookup failed", status.HTTP_502_BAD_GATEWAY)
    user_body = user_response.json()
    provider_user_id = _str_claim(user_body, "id")
    if not provider_user_id:
        raise ProviderAuthError("GitHub did not return an account id")

    emails_response = await client.get("https://api.github.com/user/emails", headers=headers)
    if emails_response.status_code >= 400:
        raise ProviderAuthError("GitHub email lookup failed", status.HTTP_502_BAD_GATEWAY)
    emails = emails_response.json()
    if not isinstance(emails, list):
        raise ProviderAuthError("GitHub returned an invalid email response")
    verified = [
        row
        for row in emails
        if isinstance(row, dict)
        and row.get("verified") is True
        and isinstance(row.get("email"), str)
        and "@" in row["email"]
    ]
    primary = next((row for row in verified if row.get("primary") is True), None)
    selected = primary or (verified[0] if verified else None)
    if selected is None:
        raise ProviderAuthError("GitHub did not return a verified email")
    return ProviderProfile(
        provider="github",
        provider_user_id=provider_user_id,
        email=auth.normalize_email(selected["email"]),
        email_verified=True,
    )


async def _consume_state(
    *,
    session: AsyncSession,
    provider: ProviderId,
    state: str,
) -> AuthProviderState:
    row = (
        await session.execute(
            select(AuthProviderState).where(AuthProviderState.state_hash == _hash_state(state))
        )
    ).scalar_one_or_none()
    if row is None or row.provider != provider:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="invalid auth state")
    if row.used_at is not None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="auth state was used")
    if _aware(row.expires_at) <= _now():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="auth state expired")
    row.used_at = _now()
    await session.commit()
    return row


def _proves_address(claim: ProviderProfile | AuthIdentity, user: User) -> bool:
    """Whether the provider verified the account's own address, not just one."""
    return claim.email_verified and claim.email.lower() == user.email.lower()


def _is_the_mailbox_owners(identity: AuthIdentity, user: User) -> bool:
    """Whether a linked sign-in belongs to whoever just proved the address.

    Not for Microsoft: links from before its addresses needed proof are stored
    as verified too. Linking again takes that proof, which Microsoft may not
    send, so for some people the removal is final.
    """
    return identity.provider != "microsoft" and _proves_address(identity, user)


async def remove_unproven_sign_ins(session: AsyncSession, user: User) -> list[AuthIdentity]:
    """Unlink what somebody other than the mailbox's owner may have added.

    The caller has moved the user's epoch in this transaction and commits it.
    """
    removed = [
        identity
        for identity in await linked_identities(session, user.id)
        if not _is_the_mailbox_owners(identity, user)
    ]
    for identity in removed:
        await session.delete(identity)
    return removed


async def _user_for_profile(
    *,
    session: AsyncSession,
    profile: ProviderProfile,
    linked_user_id: str | None,
    background_tasks: BackgroundTasks,
    linked_epoch: int = 0,
    invite_code_hash: str | None = None,
) -> User:
    now = _now()
    if linked_user_id is not None:
        # Held to the commit below, so the link is made by a live session or
        # not at all.
        await require_session_epoch(session, linked_user_id, linked_epoch)
    on_file = (
        await session.execute(
            select(AuthIdentity, User)
            .join(User, User.id == AuthIdentity.user_id)
            .where(
                AuthIdentity.provider == profile.provider,
                AuthIdentity.provider_user_id == profile.provider_user_id,
            )
        )
    ).one_or_none()
    if on_file is not None:
        identity, user = on_file
        # A link is only ever removed along with its user's epoch. The two were
        # read together, so while that epoch is current the link still exists,
        # and the session made from it ends with the next one.
        await require_session_epoch(session, user.id, user.session_epoch)
        # An empty email means the provider simply did not resend it (Apple after
        # the first authorization), not that the account lost one — so keep what
        # is already on file rather than blanking it.
        if profile.email:
            identity.email = profile.email
            identity.email_verified = profile.email_verified
        identity.last_login_at = now
        # Reads the stored flag rather than this sign-in's, because Apple sends
        # the email only on a first authorization: a returning user arrives with
        # nothing to assert, and the claim on file is the one that was proved.
        # This also catches accounts linked before provider sign-ins were
        # trusted, which would otherwise stay stuck behind the gate forever.
        # Not for Microsoft, whose stored flag may predate its proof.
        claim = profile if identity.provider == "microsoft" else identity
        if user.email_verified_at is None and _proves_address(claim, user):
            user.email_verified_at = now
        await session.commit()
        return user

    # Reaching here means there is no identity on file, so this is a first
    # sign-in and an email is the only thing that can name the account.
    if not profile.email:
        if profile.provider == "microsoft":
            # It may have sent one; `_oidc_profile` drops it without proof.
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    "this Microsoft account is not linked to SPAWN D, and Microsoft did not "
                    "confirm its email address, so it cannot be linked; sign in another way"
                ),
            )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                "this provider account is not linked yet and the provider sent no email; "
                "sign in on the web once, or revoke the app under your provider account "
                "and try again"
            ),
        )

    user: User | None = None
    adopted = False
    if linked_user_id is not None:
        user = await session.get(User, linked_user_id)
        if user is None:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="user gone")
    if user is None:
        user = (
            await session.execute(
                select(User).where(func.lower(User.email) == profile.email.lower())
            )
        ).scalar_one_or_none()
        if user is not None and not profile.email_verified:
            # The address is all that names this account, and nobody proved it.
            # With no account to open, an unproven one may still start its own,
            # as it may with a password: that stays unverified, and adoption
            # below takes it back for the address's owner.
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f"{PROVIDER_DEFINITIONS[profile.provider].name} has not verified your email "
                    "address, so it cannot sign you in to SPAWN D yet; sign in another way first"
                ),
            )
        if user is not None and user.email_verified_at is None:
            # Adopting an account that exists but was never verified, on the
            # word of a provider that *has* verified this address.
            #
            # Whoever created that row proved nothing, so it cannot be assumed
            # to be the same person now signing in — planting an unverified
            # account under someone else's address and waiting for them to
            # arrive by provider is the standard pre-hijacking move. Retiring
            # the password, bumping the epoch and dropping the sign-ins they may
            # have linked is what stops the plant from being worth anything: the
            # address's real owner keeps the account, and anyone else is left
            # holding a credential that no longer opens it. A local password set
            # legitimately but never verified is lost here too, and recovering it
            # is a password reset away.
            user.password_hash = auth.hash_random_password()
            epoch = await advance_session_epoch(session, user.id, expected=user.session_epoch)
            # The session made here is under this epoch, not whatever is current
            # by the time it is issued.
            set_committed_value(user, "session_epoch", epoch)
            await remove_unproven_sign_ins(session, user)
            adopted = True
        elif user is not None:
            await require_session_epoch(session, user.id, user.session_epoch)
    invite = None
    if user is None:
        # Creating an account, which is the moment the deployment's admission
        # rule applies. Signing in to an account that already exists, or
        # linking a provider to one, is not a signup and is never gated.
        if not await invites.signup_is_open(session):
            if invite_code_hash is None:
                raise InviteRequired(profile.provider, "SPAWN D is invite only right now")
            try:
                invite = await invites.redeem_invite_hash(session, invite_code_hash)
            except ValueError as cause:
                # One message for every failure mode, matching signup: a
                # stranger probing codes learns nothing from the difference.
                raise InviteRequired(
                    profile.provider, "this invite is not valid"
                ) from cause

        user = User(email=profile.email, password_hash=auth.hash_random_password(), created_at=now)
        session.add(user)
        await session.flush()
        if invite is not None:
            invite.used_at = now
            invite.used_by_user_id = user.id

    if user.email_verified_at is None and _proves_address(profile, user):
        # The provider has already proved control of this address, which is a
        # stronger claim than a link clicked in an inbox — and on a relayed
        # Apple address the verification mail cannot arrive at all, so leaving
        # the gate up would strand that account with nothing to diagnose.
        user.email_verified_at = now

    session.add(
        AuthIdentity(
            user_id=user.id,
            provider=profile.provider,
            provider_user_id=profile.provider_user_id,
            email=profile.email,
            email_verified=profile.email_verified,
            created_at=now,
            last_login_at=now,
        )
    )
    await session.commit()
    if adopted:
        background_tasks.add_task(end_user_sessions, user.id, user.session_epoch)
    return user


@router.get("/oauth/{provider}/start")
async def provider_start(
    provider: ProviderId,
    request: Request,
    return_to: str | None = Query(default="/"),
    redirect_uri: str | None = Query(default=None),
    invite: str | None = Query(default=None, max_length=256),
    code_challenge: str | None = Query(default=None, max_length=128),
    code_challenge_method: str | None = Query(default=None, max_length=16),
    session: AsyncSession = Depends(get_session),
    user: User | None = Depends(auth.current_user_optional),
) -> RedirectResponse:
    config = _enabled_config(provider)
    # Dated, so the oldest can be told apart when there are too many.
    browser_secret = f"{int(_now().timestamp())}.{secrets.token_urlsafe(32)}"
    state = _s256(browser_secret)
    if user is not None:
        state = _with_epoch(state, user.session_epoch)
    settings = get_settings()
    native = _native_redirect_uri(redirect_uri)
    challenge = _clean_code_challenge(code_challenge, code_challenge_method)
    session.add(
        AuthProviderState(
            state_hash=_hash_state(state),
            provider=config.definition.id,
            return_to=native or _clean_return_to(return_to),
            # Not validated here on purpose. Checking it now would turn this
            # endpoint into an oracle for probing codes, and the redemption at
            # the callback is the only check that has to hold.
            invite_code_hash=invites.hash_code(invite) if invite else None,
            # Only a native flow redeems a code later, so only it needs PKCE;
            # the browser leg already ends on a cookie for the same origin.
            code_challenge=challenge if native else None,
            user_id=user.id if user else None,
            expires_at=_now() + timedelta(minutes=settings.oauth_provider_state_ttl_minutes),
            created_at=_now(),
        )
    )
    await session.commit()
    params = {
        "client_id": config.client_id,
        "redirect_uri": _provider_redirect_uri(config.definition.id),
        "response_type": "code",
        "scope": " ".join(config.definition.scopes),
        "state": state,
    }
    if config.definition.id in {"google", "microsoft"}:
        params["prompt"] = "select_account"
    if config.definition.id == "apple":
        # Apple requires form_post the moment any scope is requested, and then
        # delivers the result as a POST body rather than query parameters.
        params["response_mode"] = "form_post"
    redirect = RedirectResponse(
        f"{config.definition.authorization_endpoint}?{urlencode(params)}",
        status_code=status.HTTP_302_FOUND,
    )
    attributes = _flow_cookie_attributes(config.definition.id)
    pending = sorted(
        (name for name in request.cookies if name.startswith(_FLOW_COOKIE_PREFIX)),
        key=lambda name: request.cookies[name],
    )
    for name in pending[: -(_MAX_FLOW_COOKIES - 1)]:
        redirect.delete_cookie(name, **attributes)
    redirect.set_cookie(
        _flow_cookie_name(state),
        browser_secret,
        max_age=settings.oauth_provider_state_ttl_minutes * 60,
        **attributes,
    )
    return redirect


@router.get("/oauth/{provider}/callback")
async def provider_callback(
    provider: ProviderId,
    request: Request,
    response: Response,
    background_tasks: BackgroundTasks,
    session: AsyncSession = Depends(get_session),
) -> Response:
    return await _complete_callback(
        background_tasks=background_tasks,
        provider=provider,
        cookies=request.cookies,
        values=dict(request.query_params),
        response=response,
        session=session,
    )


@router.post("/oauth/{provider}/callback")
async def provider_callback_post(
    provider: ProviderId,
    request: Request,
    response: Response,
    background_tasks: BackgroundTasks,
    session: AsyncSession = Depends(get_session),
) -> Response:
    """Apple's half of the callback: response_mode=form_post arrives as a POST.

    No CSRF token guards this route and none can — the request is a cross-site
    form submission from Apple, by design. The `state` value consumed below is
    what ties it to a flow this server started, and it is single-use; the cookie
    checked against it ties it to the browser that started that flow.
    """
    form = await request.form()
    values = {key: str(value) for key, value in form.items() if isinstance(value, str)}
    return await _complete_callback(
        background_tasks=background_tasks,
        provider=provider,
        cookies=request.cookies,
        values=values,
        response=response,
        session=session,
    )


async def _complete_callback(
    *,
    background_tasks: BackgroundTasks,
    provider: ProviderId,
    cookies: dict[str, str],
    values: dict[str, str],
    response: Response,
    session: AsyncSession,
) -> Response:
    config = _enabled_config(provider)
    provider_error = values.get("error")
    if provider_error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"{config.definition.name} sign-in failed: {provider_error}",
        )
    state = values.get("state", "")
    code = values.get("code", "")
    if not state or not code:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="state and code are required",
        )
    _require_starting_browser(cookies, state)
    ended = Response()
    ended.delete_cookie(_flow_cookie_name(state), **_flow_cookie_attributes(config.definition.id))
    clear_cookie = ended.headers["set-cookie"]
    try:
        answer = await _finish_flow(
            background_tasks=background_tasks,
            config=config,
            state=state,
            code=code,
            response=response,
            session=session,
        )
    except HTTPException as e:
        e.headers = {**(e.headers or {}), "set-cookie": clear_cookie}
        raise
    answer.headers.append("set-cookie", clear_cookie)
    return answer


async def _finish_flow(
    *,
    background_tasks: BackgroundTasks,
    config: AuthProviderConfig,
    state: str,
    code: str,
    response: Response,
    session: AsyncSession,
) -> Response:
    state_row = await _consume_state(session=session, provider=config.definition.id, state=state)
    try:
        profile = await _exchange_provider_code(config=config, code=code)
    except ProviderAuthError as e:
        raise HTTPException(status_code=e.status_code, detail=str(e)) from e
    native = _is_native_redirect(state_row.return_to)
    try:
        user = await _user_for_profile(
            session=session,
            profile=profile,
            linked_user_id=state_row.user_id,
            linked_epoch=_epoch_of(state) if state_row.user_id else 0,
            background_tasks=background_tasks,
            invite_code_hash=state_row.invite_code_hash,
        )
    except InviteRequired as e:
        # Hand the flow back to a surface that can ask for a code, rather than
        # ending it on a JSON body. The app gets the same signal on its own
        # scheme so it can show its invite field instead of a browser error.
        target = (
            f"{state_row.return_to}?{urlencode({'error': 'invite_required'})}"
            if native
            else _web_url(f"/signup?{urlencode({'invite_required': '1', 'provider': e.provider})}")
        )
        return RedirectResponse(target, status_code=status.HTTP_302_FOUND)
    if native:
        # The app cannot read the cookie this would otherwise set: its sign-in
        # ran in a system web view with its own jar. Hand back a single-use code
        # instead and let it trade that for a token over the API, and set no
        # session cookie — nothing here is a browser session.
        code = await _issue_exchange_code(
            session=session, user=user, code_challenge=state_row.code_challenge
        )
        return RedirectResponse(
            f"{state_row.return_to}?{urlencode({'code': code})}",
            status_code=status.HTTP_302_FOUND,
        )
    auth.set_session_cookie(response, auth.issue_session_token(user.id, user.session_epoch))
    redirect = RedirectResponse(state_row.return_to, status_code=status.HTTP_302_FOUND)
    if "set-cookie" in response.headers:
        redirect.headers.append("set-cookie", response.headers["set-cookie"])
    return redirect


@router.post(
    "/oauth/exchange",
    response_model=schemas.TokenResponse,
    dependencies=[Depends(rate_limit.limiter(rate_limit.LOGIN))],
)
async def provider_exchange(
    body: schemas.OAuthExchangeRequest,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> schemas.TokenResponse:
    """Trade a native callback's one-time code for the same token a login returns."""
    row = (
        await session.execute(
            select(AuthProviderExchange).where(
                AuthProviderExchange.code_hash == _hash_state(body.code)
            )
        )
    ).scalar_one_or_none()
    if row is None or row.used_at is not None or _aware(row.expires_at) <= _now():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="this sign-in code is invalid or has expired",
        )
    # Bind the redemption to the client that started the flow. Without this the
    # code proves only *which account* signed in, not *who asked* — so an
    # attacker could complete OAuth with their own account and lure the code
    # onto someone else's machine, where the app would sign itself into the
    # attacker's account and possess that machine under it. Consuming the row
    # first would let a wrong guess burn the user's real code, so check before
    # marking it used, and mark it used on a failed verifier too so a bad code
    # is spent either way. An app that sends a verifier also sent a challenge, so
    # a code without one came from a flow that app did not start.
    if row.code_challenge is not None or body.code_verifier:
        verifier = body.code_verifier or ""
        if not verifier or not _pkce_matches(row.code_challenge or "", verifier):
            row.used_at = _now()
            await session.commit()
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="this sign-in code was not issued to this app",
            )
    row.used_at = _now()
    await session.commit()

    user = await session.get(User, row.user_id)
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="user gone")
    if user.session_epoch != _epoch_of(body.code):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="this sign-in code is invalid or has expired",
        )
    auth.set_session_cookie(response, auth.issue_session_token(user.id, user.session_epoch))
    return schemas.TokenResponse(
        access_token=auth.issue_access_token(user.id, user.session_epoch),
        user=schemas.UserOut.model_validate(user),
    )


@router.post(
    "/oauth/apple/native",
    response_model=schemas.TokenResponse,
    dependencies=[Depends(rate_limit.limiter(rate_limit.LOGIN))],
)
async def apple_native_sign_in(
    body: schemas.AppleNativeSignInRequest,
    background_tasks: BackgroundTasks,
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> schemas.TokenResponse:
    """Sign in from the iOS Sign in with Apple sheet.

    There is no redirect, no state and no one-time code here, because there was
    no browser: the sheet runs inside the app and hands it a signed identity
    token directly. That token is the entire proof, so it is verified against
    Apple's published keys — signature, issuer, expiry and audience — before it
    is allowed to name an account.
    """
    _enabled_config("apple")
    try:
        profile = await apple_profile_from_identity_token(body.identity_token)
    except ProviderAuthError as e:
        raise HTTPException(status_code=e.status_code, detail=str(e)) from e

    # The native Apple sheet has no start URL to carry an invite, so the app
    # sends it with the identity token instead.
    try:
        user = await _user_for_profile(
            session=session,
            profile=profile,
            linked_user_id=None,
            background_tasks=background_tasks,
            invite_code_hash=invites.hash_code(body.invite) if body.invite else None,
        )
    except InviteRequired as e:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(e)) from e
    auth.set_session_cookie(response, auth.issue_session_token(user.id, user.session_epoch))
    return schemas.TokenResponse(
        access_token=auth.issue_access_token(user.id, user.session_epoch),
        user=schemas.UserOut.model_validate(user),
    )


def linked_sign_in(identity: AuthIdentity) -> schemas.LinkedSignInOut:
    definition = PROVIDER_DEFINITIONS.get(identity.provider)  # type: ignore[call-overload]
    return schemas.LinkedSignInOut(
        id=identity.id,
        provider=identity.provider,
        name=definition.name if definition else identity.provider,
        email=identity.email,
        created_at=_aware(identity.created_at),
        last_login_at=_aware(identity.last_login_at) if identity.last_login_at else None,
    )


async def linked_identities(session: AsyncSession, user_id: str) -> list[AuthIdentity]:
    rows = await session.scalars(
        select(AuthIdentity)
        .where(AuthIdentity.user_id == user_id)
        .order_by(AuthIdentity.created_at, AuthIdentity.id)
    )
    return list(rows)


@router.get("/linked-sign-ins", response_model=list[schemas.LinkedSignInOut])
async def list_linked_sign_ins(
    user: User = Depends(auth.current_user),
    session: AsyncSession = Depends(get_session),
) -> list[schemas.LinkedSignInOut]:
    return [linked_sign_in(row) for row in await linked_identities(session, user.id)]


def _password_refusal(code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status.HTTP_403_FORBIDDEN, content={"detail": message, "code": code}
    )


@router.post("/linked-sign-ins/{identity_id}/remove", response_model=schemas.SessionTokenResponse)
async def remove_linked_sign_in(
    identity_id: str,
    body: schemas.LinkedSignInRemoveRequest,
    request: Request,
    response: Response,
    background_tasks: BackgroundTasks,
    user: User = Depends(auth.current_user),
    session: AsyncSession = Depends(get_session),
) -> schemas.SessionTokenResponse | JSONResponse:
    """Unlink one provider account and end every session but the caller's.

    Nothing records which sign-in a session came from, so one made through this
    link can only be ended along with the rest.

    An account made by a provider has a password nobody knows. Without its last
    link there would be no way in, so removing that one takes the password.
    """
    user_id = user.id
    if body.password is not None:
        # Per account, since the caller is signed in to it: an address can be
        # changed at will.
        await rate_limit.enforce_identifier(user_id, rate_limit.LOGIN)
        if not auth.verify_password(body.password, user.password_hash):
            return _password_refusal("password_incorrect", "That password is not correct.")
    # First, for its lock: a second removal waits here, and then finds its
    # session ended instead of counting a link that is about to go.
    epoch = await advance_session_epoch(session, user_id, expected=user.session_epoch)
    identities = await linked_identities(session, user_id)
    identity = next((row for row in identities if row.id == identity_id), None)
    if identity is None:
        await session.rollback()
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="This sign-in is not linked."
        )
    if len(identities) == 1 and body.password is None:
        await session.rollback()
        return _password_refusal(
            "password_required",
            "This is the last sign-in linked to your account, so removing it takes your account "
            "password. If you have none, set one with a password reset, then try again.",
        )
    await session.delete(identity)
    await session.commit()
    background_tasks.add_task(end_user_sessions, user_id, epoch)
    token = auth.issue_session_token(user_id, epoch)
    auth.set_session_cookie(response, token)
    request.state.session_renewal_token = None
    return schemas.SessionTokenResponse(access_token=token)
