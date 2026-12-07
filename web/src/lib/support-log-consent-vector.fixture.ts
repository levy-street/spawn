/**
 * FIXTURE, not product code: proves one support log consent vector inside a
 * worker for `support-log-consent.test.ts`. Both vectors use the same account and
 * time, and support-log-consent.ts keeps the newest signed time per account for
 * the life of the app instance, so each vector needs a fresh instance. A worker
 * loads its own copy of every module, so the copies other test files share are
 * never evicted. Nothing in the app imports it.
 */
import { expect, spyOn } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import type vectors from "../../../proto/support-log-consent-v1-vectors.json";
import { adoptBrowserDeviceIdentity, signSupportLogConsent } from "./browser-device-identity";
import { checkedConsentTime, encodeSupportLogConsent } from "./support-log-consent";

type Vector = (typeof vectors.positive)[number];

declare const self: Worker;

self.onmessage = async (event: MessageEvent<Vector>) => {
  try {
    await prove(event.data);
    self.postMessage("proved");
  } catch (error) {
    self.postMessage(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
};

async function prove({ consent, transcript_hex, signing_seed_hex }: Vector) {
  const { signal } = new AbortController();
  const clock = spyOn(Date, "now").mockReturnValue(consent.issued_at_ms);
  try {
    for (const delta of [-86_400_000, 86_400_000]) {
      expect(checkedConsentTime(consent.issued_at_ms + delta, consent.account_id)).toBe(
        consent.issued_at_ms + delta,
      );
    }
    const bytes = encodeSupportLogConsent(consent);
    expect(Buffer.from(bytes).toString("hex")).toBe(transcript_hex);
    const { identity } = await adoptBrowserDeviceIdentity(
      consent.account_id,
      {
        seed: new Uint8Array(Buffer.from(signing_seed_hex, "hex")),
        publicKeyWire: consent.signer_public_key,
      },
      { indexedDBFactory: new IDBFactory() },
    );
    if (!consent.enabled) {
      const cryptoSign = spyOn(crypto.subtle, "sign").mockRejectedValueOnce(
        new Error("Sign failed"),
      );
      try {
        await expect(signSupportLogConsent(identity, consent, signal)).rejects.toThrow(
          "Sign failed",
        );
      } finally {
        cryptoSign.mockRestore();
      }
    } else {
      const closing = new AbortController();
      const pending = signSupportLogConsent(identity, consent, closing.signal);
      closing.abort();
      await expect(pending).rejects.toThrow("Panel closed");
    }
    expect(await signSupportLogConsent(identity, consent, signal)).toBe(consent.signature);
    const signature = new Uint8Array(Buffer.from(consent.signature, "base64url"));
    const verify = () => crypto.subtle.verify("Ed25519", identity.publicKey, signature, bytes);
    expect(await verify()).toBe(true);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] ^= 1;
      expect(await verify()).toBe(false);
      bytes[i] ^= 1;
    }
    for (const time of [
      consent.issued_at_ms,
      consent.issued_at_ms - 1,
      consent.issued_at_ms - 86_400_001,
      consent.issued_at_ms + 86_400_001,
      Number.MAX_SAFE_INTEGER + 1,
      consent.issued_at_ms + 0.5,
    ]) {
      await expect(
        signSupportLogConsent(identity, { ...consent, issued_at_ms: time }, signal),
      ).rejects.toThrow();
    }
    const overlapping = await Promise.allSettled(
      [2, 2, 1].map((delta) =>
        signSupportLogConsent(
          identity,
          {
            ...consent,
            issued_at_ms: consent.issued_at_ms + delta,
          },
          signal,
        ),
      ),
    );
    expect(overlapping.map((result) => result.status)).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
    ]);
  } finally {
    clock.mockRestore();
  }
}
