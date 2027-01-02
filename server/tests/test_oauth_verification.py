"""Provider sign-ins skip email verification, and cannot be used to inherit one."""

from __future__ import annotations

from datetime import UTC, datetime

import pytest
from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import select

from spawn_server import auth
from spawn_server.db import get_sessionmaker
from spawn_server.models import AuthIdentity, User
from spawn_server.routes.auth_providers import ProviderProfile, _user_for_profile


def _profile(
    email: str = "operator@example.com",
    *,
    verified: bool = True,
    sub: str = "sub-1",
    provider: str = "google",
):
    return ProviderProfile(
        provider=provider,
        provider_user_id=sub,
        email=email,
        email_verified=verified,
    )


async def _link(profile: ProviderProfile, linked_user_id: str | None = None) -> User:
    sm = get_sessionmaker()
    async with sm() as session:
        return await _user_for_profile(
            session=session,
            profile=profile,
            linked_user_id=linked_user_id,
            background_tasks=BackgroundTasks(),
        )


async def _account(email: str, *, verified: bool = False, **links: tuple[str, bool]) -> str:
    """A password account with these links, as provider=(email, email_verified)."""
    async with get_sessionmaker()() as session:
        user = User(
            email=email,
            password_hash=auth.hash_password("its-password"),
            email_verified_at=datetime.now(UTC) if verified else None,
        )
        session.add(user)
        await session.flush()
        for provider, (address, proven) in links.items():
            session.add(
                AuthIdentity(
                    user_id=user.id,
                    provider=provider,
                    provider_user_id=f"{provider}-linked",
                    email=address,
                    email_verified=proven,
                )
            )
        await session.commit()
        return user.id


async def _stored(user_id: str) -> tuple[User, set[tuple[str, str]]]:
    async with get_sessionmaker()() as session:
        user = await session.get(User, user_id)
        assert user is not None
        rows = await session.scalars(select(AuthIdentity).where(AuthIdentity.user_id == user_id))
        return user, {(row.provider, row.provider_user_id) for row in rows}


class TestNewAccounts:
    async def test_a_provider_account_is_verified_on_creation(self, app):
        user = await _link(_profile())
        assert user.email_verified_at is not None

    async def test_a_relayed_apple_address_is_verified_on_creation(self, app):
        user = await _link(_profile("Abc123@PrivateRelay.appleid.com", provider="apple"))
        assert user.email_verified_at is not None

    async def test_an_unverified_address_starts_an_unverified_account(self, app):
        user = await _link(_profile("new@example.com", verified=False, provider="apple"))
        assert user.email_verified_at is None
        # The address's owner still gets it, without the sign-in that started it.
        owner = await _link(_profile("new@example.com"))
        assert owner.id == user.id
        stored, links = await _stored(user.id)
        assert stored.email_verified_at is not None
        assert links == {("google", "sub-1")}


class TestAnUnverifiedAddress:
    @pytest.mark.parametrize("account_verified", [True, False])
    async def test_it_does_not_open_an_existing_account(self, app, account_verified):
        user_id = await _account("known@example.com", verified=account_verified)
        with pytest.raises(HTTPException) as refused:
            await _link(_profile("Known@example.com", verified=False, provider="apple"))
        assert refused.value.status_code == 400
        assert "sign in another way first" in refused.value.detail
        stored, links = await _stored(user_id)
        assert links == set()
        assert (stored.email_verified_at is not None) is account_verified
        assert stored.session_epoch == 0

    async def test_one_already_linked_still_signs_in(self, app):
        user_id = await _account("known@example.com", apple=("known@example.com", False))
        again = _profile("known@example.com", verified=False, provider="apple", sub="apple-linked")
        user = await _link(again)
        assert user.id == user_id
        assert user.email_verified_at is None


    @pytest.mark.parametrize("provider", ["microsoft", "apple"])
    async def test_a_first_sign_in_without_one_is_refused_in_the_providers_terms(
        self, app, provider
    ):
        with pytest.raises(HTTPException) as refused:
            await _link(_profile("", verified=False, provider=provider))
        assert refused.value.status_code == 400
        microsoft = provider == "microsoft"
        assert ("Microsoft did not confirm" in refused.value.detail) is microsoft
        assert ("revoke the app" in refused.value.detail) is not microsoft


class TestAnotherAddress:
    async def test_linking_one_does_not_verify_the_accounts_own(self, app):
        user_id = await _account("mine@example.com")
        linked = await _link(_profile("other@example.org"), linked_user_id=user_id)
        assert linked.id == user_id
        assert linked.email_verified_at is None
        again = await _link(_profile("other@example.org"))
        assert again.id == user_id
        assert again.email_verified_at is None

    async def test_the_accounts_own_counts_in_any_case(self, app):
        user_id = await _account("mine@example.com")
        linked = await _link(_profile("Mine@Example.com"), linked_user_id=user_id)
        assert linked.email_verified_at is not None

    @pytest.mark.parametrize("proven", [True, False])
    async def test_a_stored_microsoft_claim_needs_proof_now(self, app, proven):
        """Links from before its addresses needed proof are stored as verified."""
        user_id = await _account("mine@example.com", microsoft=("mine@example.com", True))
        profile = _profile(
            "mine@example.com" if proven else "",
            verified=proven,
            provider="microsoft",
            sub="microsoft-linked",
        )
        user = await _link(profile)
        assert user.id == user_id
        assert (user.email_verified_at is not None) is proven


class TestReturningUsers:
    async def test_a_second_sign_in_keeps_the_account_verified(self, app):
        first = await _link(_profile())
        second = await _link(_profile())
        assert first.id == second.id
        assert second.email_verified_at is not None

    async def test_an_account_linked_before_this_change_is_caught_up(self, app):
        """A user stranded behind the old gate must not stay stuck there."""
        user = await _link(_profile())
        sm = get_sessionmaker()
        async with sm() as session:
            row = await session.get(User, user.id)
            assert row is not None
            row.email_verified_at = None
            await session.commit()

        # Apple sends no email on a repeat sign-in; the stored claim carries it.
        again = await _link(_profile(email="", verified=False))
        assert again.email_verified_at is not None

    async def test_a_repeat_sign_in_without_an_email_keeps_the_stored_one(self, app):
        await _link(_profile())
        await _link(_profile(email="", verified=False))
        sm = get_sessionmaker()
        async with sm() as session:
            identity = (await session.execute(select(AuthIdentity))).scalar_one()
            assert identity.email == "operator@example.com"


class TestAdoptingALocalAccount:
    async def test_an_unverified_local_account_loses_its_password(self, app):
        """The pre-hijacking guard.

        Planting an unverified account under someone else's address and waiting
        for them to arrive by provider is the standard attack. Adoption must not
        hand the planter a now-verified account they still hold the password to.
        """
        sm = get_sessionmaker()
        async with sm() as session:
            planted = User(
                email="victim@example.com",
                password_hash=auth.hash_password("attacker-knows-this"),
            )
            session.add(planted)
            await session.commit()
            planted_hash = planted.password_hash
            planted_epoch = planted.session_epoch

        user = await _link(_profile("victim@example.com"))

        assert user.email_verified_at is not None
        assert user.password_hash != planted_hash
        assert not auth.verify_password("attacker-knows-this", user.password_hash)
        # Any session minted against the planted account is refused as well.
        assert user.session_epoch == planted_epoch + 1

    async def test_it_loses_the_sign_ins_a_reset_would_remove(self, app):
        links = {
            "github": ("other@example.org", True),
            "apple": ("owner@example.com", False),
            "microsoft": ("owner@example.com", True),
            "google": ("Owner@example.com", True),
        }
        planted = await _account("owner@example.com", **links)
        verified = await _account("verified@example.com", verified=True)
        await _link(_profile("else@example.org", sub="else"), linked_user_id=verified)

        user = await _link(_profile("owner@example.com", sub="owners"))
        assert user.id == planted
        assert (await _stored(planted))[1] == {("google", "google-linked"), ("google", "owners")}

        # Nothing to take back from an account whose address was proved.
        await _link(_profile("verified@example.com", sub="verified"))
        assert (await _stored(verified))[1] == {("google", "else"), ("google", "verified")}

    async def test_an_already_verified_account_keeps_its_password(self, app):
        """Nothing to defend against: the real owner proved the address."""
        sm = get_sessionmaker()
        async with sm() as session:
            owner = User(
                email="owner@example.com",
                password_hash=auth.hash_password("my-own-password"),
                email_verified_at=datetime.now(UTC),
            )
            session.add(owner)
            await session.commit()
            original_hash = owner.password_hash
            original_epoch = owner.session_epoch

        user = await _link(_profile("owner@example.com"))

        assert user.password_hash == original_hash
        assert user.session_epoch == original_epoch
        assert auth.verify_password("my-own-password", user.password_hash)

    async def test_explicit_linking_from_a_signed_in_session_is_untouched(self, app):
        """Linking a provider while already signed in proves the account is yours."""
        sm = get_sessionmaker()
        async with sm() as session:
            me = User(email="me@example.com", password_hash=auth.hash_password("keep-me"))
            session.add(me)
            await session.commit()
            my_id, my_hash = me.id, me.password_hash

        user = await _link(_profile("me@example.com"), linked_user_id=my_id)

        assert user.id == my_id
        assert user.password_hash == my_hash
        assert user.email_verified_at is not None
