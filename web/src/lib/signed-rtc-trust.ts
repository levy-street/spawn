import {
  type BrowserDeviceIdentity,
  BrowserDeviceIdentityError,
  type BrowserDeviceIdentityStorageOptions,
  loadBrowserDeviceIdentity,
} from "./browser-device-identity";
import {
  BrowserHostPinError,
  type BrowserHostPinErrorCode,
  type BrowserHostPinStorageOptions,
  browserHostPinServerOrigin,
  loadBrowserHostPinByHostId,
  resolveActiveBrowserHostPin,
} from "./browser-host-pins";
import type { SignedRtcTrustCapability } from "./signed-rtc-live";
import { decodeEd25519PublicKeyWire } from "./signed-signal";
import { signRtcSignalWire } from "./signed-signal-wire";

/**
 * Why a live signaling connection was refused. Every reason means the local
 * trust state could not authorize a signed session AND the host is (or may be)
 * pinned, so a raw fallback would be a downgrade. The caller must surface the
 * refusal and MUST NOT open a raw connection.
 */
export type SignedRtcRefusalReason =
  /** Server presented a different key than the locally approved pin. */
  | "host_key_substituted"
  /** The matching local pin was explicitly revoked; re-approval is required. */
  | "host_key_revoked"
  /** Host is locally pinned, but the server presented no key at all (null). */
  | "host_key_withheld"
  /** Host is pinned, but this browser holds no signing identity to sign offers. */
  | "browser_identity_unavailable"
  /** The local pin store could not be consulted; fail closed. */
  | "pin_storage_error";

/**
 * One honest explanation per refusal, shared by every surface that shows one
 * (the terminal's connection chip, the host page, the file explorer). The
 * refusal itself never softens — there is no "accept the new identity" path
 * anywhere — but `host_key_substituted` names BOTH possibilities truthfully:
 * the owner's own reinstall/re-key cycle is indistinguishable from a
 * substitution attack by design, so the copy explains the fork instead of
 * accusing, and SIGNED_RTC_REFUSAL_NEXT_STEP carries the one safe exit.
 */
export const SIGNED_RTC_REFUSAL_DETAIL: Record<SignedRtcRefusalReason, string> = {
  host_key_substituted:
    "This host answered with a different identity than the one this device approved. Either the host's software was reinstalled — a reinstall gives it a new identity — or something between you and the host is impersonating it. This device won't connect either way.",
  host_key_revoked:
    "You removed this host's approved identity from this device. Possess it again from its terminal to reconnect.",
  host_key_withheld:
    "The server presented no identity for this host, but this device holds an approved one for it. Connection blocked.",
  browser_identity_unavailable:
    "This browser has no signing identity for your account, so it cannot make a verified connection to this approved host.",
  pin_storage_error:
    "This device's saved host approvals could not be read; connection blocked to stay safe.",
};

/**
 * The safe next step for a refusal that has one. For `host_key_substituted`
 * it is deliberately the full re-verification ceremony — remove, then possess
 * again from the host's own terminal — NEVER an accept-the-new-key shortcut:
 * accepting in place is precisely what an impersonator needs.
 */
export const SIGNED_RTC_REFUSAL_NEXT_STEP: Partial<Record<SignedRtcRefusalReason, string>> = {
  host_key_substituted:
    "If you reinstalled this host yourself, remove it here, then run `spawnd possess` in its terminal — possessing it again is the re-verification.",
  host_key_revoked: "Run `spawnd possess` in the host's terminal to verify it fresh.",
};

/**
 * Why the host page's ways in stay shut while its identity-conflict panel is
 * up: the reason its disabled Files control gives. Mobile's host page says the
 * same words (mobile/src/components/hosts/host-trust-copy.ts).
 */
export const HOST_IDENTITY_BLOCKED_REASON =
  "Connections to this host are blocked until it is removed and possessed again.";

/**
 * What stood in the way of a signed session, where the decision alone does
 * not say: no WebCrypto, no usable host key from the server, or this
 * browser's device key unreadable or absent. Diagnostic only: a device
 * connection that gives up names it to the server in its `rtc.abandon` frame
 * (#182); nothing decides on it.
 */
export type SignedRtcTrustCause =
  | "no_webcrypto"
  | "host_key_missing"
  | "identity_unreadable"
  | "identity_missing";

/**
 * The trust decision for one live RTC connection generation.
 * - `signed`   — offers are signed with this browser's identity. Either a
 *   local pin matched (host fully verified), or the host is unpinned and the
 *   capability anchors on the server's claimed key ("signed TOFU": the daemon
 *   can authenticate this browser — mandatory under enforcement — while our
 *   verification of the host is first-contact material, exactly as trusting
 *   a raw TOFU connection was, except the answer must now verify at all).
 * - `unpinned` — this host has never been approved AND no signed session is
 *   possible (no claimed key, or no local identity); raw TOFU first-contact
 *   is acceptable (unchanged legacy behavior).
 * - `refuse`   — the host is (or may be) pinned but cannot be verified; the
 *   caller must NOT connect, signed or raw.
 */
export type SignedRtcTrustDecision =
  | {
      readonly mode: "signed";
      readonly capability: SignedRtcTrustCapability;
      /**
       * True when the capability anchors on a locally approved pin — the host
       * is fully verified. False for signed TOFU, where the daemon
       * authenticates this browser but our knowledge of the host key is
       * first-contact material. Surfaced so the UI can tell the two apart.
       */
      readonly hostVerified: boolean;
    }
  | { readonly mode: "unpinned"; readonly cause?: SignedRtcTrustCause }
  | {
      readonly mode: "refuse";
      readonly reason: SignedRtcRefusalReason;
      readonly cause?: SignedRtcTrustCause;
      /**
       * Set when the refusal comes from local storage that could not be READ
       * (an IndexedDB open or transaction that failed, as WebKit's does after
       * a sleep), not from anything the store or the server said. It is still
       * a refusal: this attempt opens nothing, signed or raw. It only lets the
       * caller ask the store again on its ordinary reconnect schedule, where
       * a verdict (substituted, revoked, withheld key; a missing identity; a
       * corrupt or over-full store) stays terminal.
       */
      readonly storageReadFailed?: true;
    };

export interface ResolveSignedRtcTrustInput {
  readonly accountId: string;
  readonly hostId: string;
  /** Host public key as CLAIMED by the (untrusted) server Host API; may be
   * null. Its fingerprint is always derived locally from this key (mesh B5)
   * — the server serves no fingerprint and none would be accepted here. */
  readonly claimedHostPublicKey: string | null;
  /** Defaults to the current server origin used for pin scoping. */
  readonly origin?: string;
  /**
   * Liveness of the browser trust epoch for this connection generation. The
   * returned capability re-asserts it across every async signing/verifying
   * boundary, so it must return false (or throw) the instant the epoch ends
   * (logout, account switch, generation superseded, tab invalidation).
   */
  readonly isActive: () => boolean;
  /** Test-only IndexedDB injection for the host-pin store. */
  readonly hostPinStorage?: BrowserHostPinStorageOptions;
  /** Test-only IndexedDB injection for the device-identity store. */
  readonly deviceIdentityStorage?: BrowserDeviceIdentityStorageOptions;
}

/**
 * Decide, from LOCAL trust state only, whether a live RTC connection to `hostId`
 * must be signed, may be raw, or must be refused. The server's claimed key is
 * an untrusted input — a pin match is required to trust it, and its absence or
 * divergence for an already-pinned host is a downgrade signal, not a reason to
 * fall back to raw.
 */
export async function resolveSignedRtcTrust(
  input: ResolveSignedRtcTrustInput,
): Promise<SignedRtcTrustDecision> {
  // Without WebCrypto (i.e. a non-secure context) no pin can ever have been
  // approved in THIS origin: the pin store is origin-scoped and approving one
  // requires signing. There is therefore nothing to downgrade from, and a
  // signed session is impossible. Treat it as unpinned rather than refusing
  // every connection — refusing here would break all traffic on such an origin
  // without protecting anything.
  if (typeof globalThis.crypto?.subtle === "undefined") {
    return { mode: "unpinned", cause: "no_webcrypto" };
  }

  const origin = input.origin ?? browserHostPinServerOrigin();

  let resolvedHostPublicKeyWire: string;
  try {
    resolvedHostPublicKeyWire = await resolveActiveBrowserHostPin(
      {
        accountId: input.accountId,
        origin,
        hostId: input.hostId,
        claimedHostPublicKey: input.claimedHostPublicKey,
      },
      input.hostPinStorage ?? {},
    );
  } catch (error) {
    return await decideAfterResolveFailure(input, origin, error);
  }

  // A local pin matched the server's claimed key: signed signaling is mandatory
  // for this host from here on.
  let identity: BrowserDeviceIdentity | null;
  try {
    identity = await loadBrowserDeviceIdentity(input.accountId, input.deviceIdentityStorage ?? {});
  } catch (error) {
    return {
      mode: "refuse",
      reason: "browser_identity_unavailable",
      cause: "identity_unreadable",
      ...(isDeviceIdentityReadFailure(error) ? { storageReadFailed: true } : {}),
    };
  }
  if (identity === null) {
    // A pinned host must never be reached over a raw path, so a missing signing
    // identity is a hard refusal rather than a silent downgrade.
    return { mode: "refuse", reason: "browser_identity_unavailable", cause: "identity_missing" };
  }

  const signer = identity;
  const capability: SignedRtcTrustCapability = {
    browserPublicKeyWire: signer.publicKeyWire,
    hostPublicKeyWire: resolvedHostPublicKeyWire,
    signOffer: (signalInput) => signRtcSignalWire(signer, signalInput),
    assertActive: () => {
      if (!input.isActive()) {
        throw new Error("signed RTC trust epoch is no longer active");
      }
    },
  };
  return { mode: "signed", capability, hostVerified: true };
}

async function decideAfterResolveFailure(
  input: ResolveSignedRtcTrustInput,
  origin: string,
  error: unknown,
): Promise<SignedRtcTrustDecision> {
  if (!(error instanceof BrowserHostPinError)) {
    // Unexpected failure consulting the pin store: fail closed.
    return { mode: "refuse", reason: "pin_storage_error" };
  }

  switch (error.code) {
    case "revoked_pin":
      return { mode: "refuse", reason: "host_key_revoked" };
    case "host_id_key_conflict":
    case "fingerprint_mismatch":
      return { mode: "refuse", reason: "host_key_substituted" };
    case "missing_pin":
    case "null_key": {
      // The server's claimed key is not (or not yet) an approved pin. That is a
      // legitimate unpinned/TOFU host UNLESS this hostId is already locally
      // pinned — in which case a null/absent/foreign key is a downgrade attempt
      // and the connection must be refused.
      const binding = await hostIdBinding(input, origin);
      if (binding === "pinned") {
        return {
          mode: "refuse",
          reason: error.code === "null_key" ? "host_key_withheld" : "host_key_substituted",
        };
      }
      if (binding !== "unpinned") {
        // Whether this hostId is pinned could not be determined. That is a
        // storage problem, never evidence of a substituted key: refuse as
        // one (fail closed, no raw or TOFU fallback).
        return binding;
      }
      return await signedTofuOrUnpinned(input);
    }
    default:
      // invalid_account, invalid_host_id, storage_failure, corrupt_record, etc.
      // None can authorize a raw connection to a keyed host: fail closed.
      return pinStorageRefusal(error);
  }
}

/** Pin-store failures that are a failed READ (open, transaction, a write race
 *  with another page), which the next attempt may not meet again. Everything
 *  else the store throws (corrupt, over capacity, conflicting records, an
 *  invalid key or scope) is what it holds or was given, and stays terminal. */
const PIN_STORE_READ_FAILURES: ReadonlySet<BrowserHostPinErrorCode> = new Set([
  "storage_failure",
  "storage_unavailable",
  "concurrent_modification",
]);

function pinStorageRefusal(error: unknown): SignedRtcTrustDecision {
  return error instanceof BrowserHostPinError && PIN_STORE_READ_FAILURES.has(error.code)
    ? { mode: "refuse", reason: "pin_storage_error", storageReadFailed: true }
    : { mode: "refuse", reason: "pin_storage_error" };
}

/** The device-key store's own read failures, by the same rule. */
function isDeviceIdentityReadFailure(error: unknown): boolean {
  return (
    error instanceof BrowserDeviceIdentityError &&
    (error.code === "storage_failure" || error.code === "storage_unavailable")
  );
}

/**
 * A never-pinned host used to mean raw TOFU — which enforcement-enabled
 * daemons refuse, stranding devices that ARE trusted daemon-side (endorsed)
 * but hold no local pin yet. When this browser has a signing identity and the
 * server claims a parseable host key, sign anyway: the daemon authenticates
 * this browser, and the answer must verify against the claimed key (raw
 * checked nothing). The claimed key remains untrusted first-contact material
 * — this path never creates, binds, or reactivates any local pin, and every
 * pinned-host refusal above is unaffected. If the server lied about the key,
 * the real daemon's envelope check fails and no connection forms.
 */
async function signedTofuOrUnpinned(
  input: ResolveSignedRtcTrustInput,
): Promise<SignedRtcTrustDecision> {
  const claimed = input.claimedHostPublicKey;
  if (claimed === null) return { mode: "unpinned", cause: "host_key_missing" };
  try {
    decodeEd25519PublicKeyWire(claimed);
  } catch {
    return { mode: "unpinned", cause: "host_key_missing" };
  }
  let identity: BrowserDeviceIdentity | null;
  try {
    identity = await loadBrowserDeviceIdentity(input.accountId, input.deviceIdentityStorage ?? {});
  } catch {
    return { mode: "unpinned", cause: "identity_unreadable" };
  }
  if (identity === null) return { mode: "unpinned", cause: "identity_missing" };

  const signer = identity;
  const capability: SignedRtcTrustCapability = {
    browserPublicKeyWire: signer.publicKeyWire,
    hostPublicKeyWire: claimed,
    signOffer: (signalInput) => signRtcSignalWire(signer, signalInput),
    assertActive: () => {
      if (!input.isActive()) {
        throw new Error("signed RTC trust epoch is no longer active");
      }
    },
  };
  return { mode: "signed", capability, hostVerified: false };
}

/**
 * Whether this hostId is bound to a local pin, or the refusal to give when
 * that cannot be determined. An undeterminable binding still fails closed (the
 * connection is refused rather than silently downgraded), but as the storage
 * problem it is: reporting it as `host_key_substituted` told the person their
 * host's key had been substituted whenever IndexedDB hiccuped.
 */
async function hostIdBinding(
  input: ResolveSignedRtcTrustInput,
  origin: string,
): Promise<"pinned" | "unpinned" | SignedRtcTrustDecision> {
  try {
    const bound = await loadBrowserHostPinByHostId(
      { accountId: input.accountId, origin, hostId: input.hostId },
      input.hostPinStorage ?? {},
    );
    return bound === null ? "unpinned" : "pinned";
  } catch (error) {
    return pinStorageRefusal(error);
  }
}
