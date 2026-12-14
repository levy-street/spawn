import { beforeEach, describe, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import {
  BROWSER_DEVICE_IDENTITY_DATABASE_NAME,
  BROWSER_DEVICE_IDENTITY_STORAGE_VERSION,
  loadOrCreateBrowserDeviceIdentity,
} from "./browser-device-identity";
import {
  approveBrowserHostPin,
  BROWSER_HOST_PIN_DATABASE_NAME,
  BROWSER_HOST_PIN_STORAGE_VERSION,
  BROWSER_HOST_PIN_STORE_NAME,
  resolveActiveBrowserHostPin,
  revokeBrowserHostPin,
} from "./browser-host-pins";
import { resolveSignedRtcTrust } from "./signed-rtc-trust";
import { ed25519PublicKeyFingerprint } from "./signed-signal";

const ACCOUNT = "00000000-0000-4000-8000-000000000001";
const HOST_ID = "00000000-0000-4000-8000-000000000003";
const ORIGIN = "https://spawn.example";
const HOST_KEY = "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw";
const OTHER_HOST_KEY = "11qYAYdk9Jt0uvL7Tp_5eQK8heP0LOEYVVt4dSK3M3A";

let hostFactory: IDBFactory;
let deviceFactory: IDBFactory;
let HOST_FP: string;

const hostPinStorage = () => ({ indexedDBFactory: hostFactory, now: () => 1_000 }) as const;
const deviceIdentityStorage = () => ({ indexedDBFactory: deviceFactory }) as const;

async function seedPin(key = HOST_KEY, fingerprint = HOST_FP): Promise<void> {
  await approveBrowserHostPin(
    { accountId: ACCOUNT, origin: ORIGIN, hostPublicKey: key, hostFingerprint: fingerprint },
    hostPinStorage(),
  );
}

/** Bind HOST_ID to a locally-approved key by performing one honest resolve. */
async function bindHostId(key = HOST_KEY): Promise<void> {
  await resolveActiveBrowserHostPin(
    {
      accountId: ACCOUNT,
      origin: ORIGIN,
      hostId: HOST_ID,
      claimedHostPublicKey: key,
    },
    hostPinStorage(),
  );
}

async function seedDeviceIdentity(): Promise<void> {
  await loadOrCreateBrowserDeviceIdentity(ACCOUNT, deviceIdentityStorage());
}

function resolve(overrides: Partial<Parameters<typeof resolveSignedRtcTrust>[0]> = {}) {
  return resolveSignedRtcTrust({
    accountId: ACCOUNT,
    hostId: HOST_ID,
    origin: ORIGIN,
    claimedHostPublicKey: HOST_KEY,
    isActive: () => true,
    hostPinStorage: hostPinStorage(),
    deviceIdentityStorage: deviceIdentityStorage(),
    ...overrides,
  });
}

beforeEach(async () => {
  hostFactory = new IDBFactory();
  deviceFactory = new IDBFactory();
  HOST_FP = await ed25519PublicKeyFingerprint(HOST_KEY);
});

describe("resolveSignedRtcTrust gate", () => {
  test("pinned host + matching claimed key => signed (mandatory)", async () => {
    await seedPin();
    await seedDeviceIdentity();
    const decision = await resolve();
    expect(decision.mode).toBe("signed");
    if (decision.mode !== "signed") throw new Error("unreachable");
    expect(decision.hostVerified).toBe(true);
    expect(decision.capability.hostPublicKeyWire).toBe(HOST_KEY);
    expect(typeof decision.capability.signOffer).toBe("function");
  });

  test("never-approved keyed host with an identity => signed TOFU on the claimed key", async () => {
    // The daemon can authenticate this browser (mandatory under enforcement)
    // even though the host is first-contact; the claimed key anchors answer
    // verification, which the raw path never had. No pin is created.
    await seedDeviceIdentity();
    const decision = await resolve();
    expect(decision.mode).toBe("signed");
    if (decision.mode !== "signed") throw new Error("unreachable");
    // First contact: signed, but the host is NOT verified — the UI must be
    // able to tell this apart from a pin-anchored session.
    expect(decision.hostVerified).toBe(false);
    expect(decision.capability.hostPublicKeyWire).toBe(HOST_KEY);
    expect(typeof decision.capability.signOffer).toBe("function");
  });

  test("never-approved keyed host without an identity => unpinned (raw TOFU)", async () => {
    const decision = await resolve();
    expect(decision.mode).toBe("unpinned");
    if (decision.mode !== "unpinned") throw new Error("unreachable");
    expect(decision.cause).toBe("identity_missing");
  });

  test("signed TOFU never creates or binds a local pin", async () => {
    await seedDeviceIdentity();
    const first = await resolve();
    expect(first.mode).toBe("signed");
    // A later withheld key must still be treated as a never-pinned host (raw
    // or refused elsewhere), not as a downgrade from a pin this path must not
    // have created.
    const withheld = await resolve({ claimedHostPublicKey: null });
    expect(withheld.mode).toBe("unpinned");
  });

  test("null claimed key on a never-pinned host => unpinned (legacy preserved)", async () => {
    const decision = await resolve({ claimedHostPublicKey: null });
    expect(decision.mode).toBe("unpinned");
    if (decision.mode !== "unpinned") throw new Error("unreachable");
    expect(decision.cause).toBe("host_key_missing");
  });

  test("DOWNGRADE: null claimed key on an already-pinned hostId => refuse (withheld)", async () => {
    await seedPin();
    await bindHostId();
    const decision = await resolve({ claimedHostPublicKey: null });
    expect(decision.mode).toBe("refuse");
    if (decision.mode !== "refuse") throw new Error("unreachable");
    expect(decision.reason).toBe("host_key_withheld");
  });

  test("SUBSTITUTION: foreign key on an already-pinned hostId => refuse (substituted)", async () => {
    await seedPin();
    await bindHostId();
    const decision = await resolve({ claimedHostPublicKey: OTHER_HOST_KEY });
    expect(decision.mode).toBe("refuse");
    if (decision.mode !== "refuse") throw new Error("unreachable");
    expect(decision.reason).toBe("host_key_substituted");
  });

  test("revoked pin => refuse (revoked), never raw", async () => {
    await seedPin();
    await bindHostId();
    await revokeBrowserHostPin(
      {
        accountId: ACCOUNT,
        origin: ORIGIN,
        targetHostId: HOST_ID,
        claimedHostId: HOST_ID,
        claimedHostPublicKey: HOST_KEY,
      },
      hostPinStorage(),
    );
    const decision = await resolve();
    expect(decision.mode).toBe("refuse");
    if (decision.mode !== "refuse") throw new Error("unreachable");
    expect(decision.reason).toBe("host_key_revoked");
  });

  test("pinned host but no browser signing identity => refuse (never downgrade)", async () => {
    await seedPin();
    // deliberately do NOT seed a device identity
    const decision = await resolve();
    expect(decision.mode).toBe("refuse");
    if (decision.mode !== "refuse") throw new Error("unreachable");
    expect(decision.reason).toBe("browser_identity_unavailable");
    expect(decision.cause).toBe("identity_missing");
  });

  test("an unreadable identity is told apart from a missing one", async () => {
    // Diagnostic only (#182): the decision itself is unchanged.
    const unreadable = { indexedDBFactory: null } as const;
    const unpinned = await resolve({ deviceIdentityStorage: unreadable });
    expect(unpinned).toEqual({ mode: "unpinned", cause: "identity_unreadable" });
    await seedPin();
    const pinned = await resolve({ deviceIdentityStorage: unreadable });
    expect(pinned).toEqual({
      mode: "refuse",
      reason: "browser_identity_unavailable",
      cause: "identity_unreadable",
      storageReadFailed: true,
    });
  });

  test("a store that fails once is read afresh next time: nothing remembers the failure", async () => {
    // #182, candidate C: each decision opens both databases anew and closes
    // them, so neither a failed open nor a closed connection outlives it.
    await seedPin();
    await bindHostId();
    await seedDeviceIdentity();
    const failOnce = (factory: IDBFactory) => {
      let failures = 1;
      return {
        open: (...args: Parameters<IDBFactory["open"]>) => {
          if (failures-- > 0) throw new DOMException("backing store lost", "UnknownError");
          return factory.open(...args);
        },
      } as unknown as IDBFactory;
    };
    const pins = { indexedDBFactory: failOnce(hostFactory), now: () => 1_000 };
    const identities = { indexedDBFactory: failOnce(deviceFactory) };
    const first = await resolve({ hostPinStorage: pins });
    expect(first.mode).toBe("refuse");
    if (first.mode !== "refuse") throw new Error("unreachable");
    expect(first.reason).toBe("pin_storage_error");
    expect(first.storageReadFailed).toBe(true);
    expect((await resolve({ hostPinStorage: pins })).mode).toBe("signed");
    const second = await resolve({ deviceIdentityStorage: identities });
    expect(second.mode).toBe("refuse");
    if (second.mode !== "refuse") throw new Error("unreachable");
    expect(second.cause).toBe("identity_unreadable");
    expect(second.storageReadFailed).toBe(true);
    expect((await resolve({ deviceIdentityStorage: identities })).mode).toBe("signed");
  });

  test("a failed read while checking a host's binding is a storage error, never a substituted or withheld key", async () => {
    // The binding check runs when the claimed key matches no pin. A store that
    // cannot be read there still refuses (fail closed), but as the read
    // failure it is: it used to tell the person the host's key had been
    // substituted (or withheld) whenever IndexedDB hiccuped.
    await seedDeviceIdentity();
    const failingOpen = (factory: IDBFactory, fail: (n: number) => boolean) => {
      let opens = 0;
      return {
        open: (...args: Parameters<IDBFactory["open"]>) => {
          if (fail(++opens)) throw new DOMException("backing store lost", "UnknownError");
          return factory.open(...args);
        },
      } as unknown as IDBFactory;
    };
    // A key no pin holds: the resolve reads fine (missing_pin), the binding
    // check's read (the second open) fails.
    await seedPin();
    const missing = await resolve({
      claimedHostPublicKey: OTHER_HOST_KEY,
      hostPinStorage: {
        indexedDBFactory: failingOpen(hostFactory, (n) => n === 2),
        now: () => 1_000,
      },
    });
    expect(missing).toEqual({
      mode: "refuse",
      reason: "pin_storage_error",
      storageReadFailed: true,
    });
    // No key at all: the binding check is the only read, and it fails.
    const withheld = await resolve({
      claimedHostPublicKey: null,
      hostPinStorage: { indexedDBFactory: failingOpen(hostFactory, () => true), now: () => 1_000 },
    });
    expect(withheld).toEqual({
      mode: "refuse",
      reason: "pin_storage_error",
      storageReadFailed: true,
    });
  });

  test("a store that reads but holds a corrupt record stays a refusal with no retry", async () => {
    // Only a failed read is retried; what the store holds is a verdict.
    await seedDeviceIdentity();
    const database = await new Promise<IDBDatabase>((done, fail) => {
      const request = hostFactory.open(
        BROWSER_HOST_PIN_DATABASE_NAME,
        BROWSER_HOST_PIN_STORAGE_VERSION,
      );
      request.onupgradeneeded = () =>
        request.result.createObjectStore(BROWSER_HOST_PIN_STORE_NAME, { keyPath: "recordId" });
      request.onsuccess = () => done(request.result);
      request.onerror = () => fail(request.error);
    });
    await new Promise<void>((done, fail) => {
      const transaction = database.transaction(BROWSER_HOST_PIN_STORE_NAME, "readwrite");
      transaction.objectStore(BROWSER_HOST_PIN_STORE_NAME).put({ recordId: "junk" });
      transaction.oncomplete = () => done();
      transaction.onerror = () => fail(transaction.error);
    });
    database.close();
    expect(await resolve()).toEqual({ mode: "refuse", reason: "pin_storage_error" });
  });

  describe("a freshly opened store whose transactions fail", () => {
    /** Opens that succeed, but whose first `failures` handles cannot start a
     *  transaction: WebKit's lost IndexedDB connection on a new handle. */
    const lostHandles = (factory: IDBFactory, failures: number) =>
      ({
        open: (...args: Parameters<IDBFactory["open"]>) => {
          const request = factory.open(...args);
          if (failures-- <= 0) return request;
          // The handle opens; the moment the store's code sees it, starting a
          // transaction on it throws.
          request.addEventListener("success", () => {
            Object.defineProperty(request.result, "transaction", {
              value: () => {
                throw new DOMException(
                  "Connection to Indexed Database server lost",
                  "InvalidStateError",
                );
              },
            });
          });
          return request;
        },
      }) as unknown as IDBFactory;

    beforeEach(async () => {
      await seedPin();
      await bindHostId();
      await seedDeviceIdentity();
    });

    test("is a failed read of the saved host approvals: refused, then retried", async () => {
      const pins = { indexedDBFactory: lostHandles(hostFactory, 1), now: () => 1_000 };
      expect(await resolve({ hostPinStorage: pins })).toEqual({
        mode: "refuse",
        reason: "pin_storage_error",
        storageReadFailed: true,
      });
      expect((await resolve({ hostPinStorage: pins })).mode).toBe("signed");
    });

    test("is a failed read of the device key: refused, then retried", async () => {
      const devices = { indexedDBFactory: lostHandles(deviceFactory, 1) };
      expect(await resolve({ deviceIdentityStorage: devices })).toEqual({
        mode: "refuse",
        reason: "browser_identity_unavailable",
        cause: "identity_unreadable",
        storageReadFailed: true,
      });
      expect((await resolve({ deviceIdentityStorage: devices })).mode).toBe("signed");
    });
  });

  test("a store with the wrong shape is still corrupt: a refusal with no retry", async () => {
    await seedDeviceIdentity();
    const wrongShape = (factory: IDBFactory, name: string, version: number) =>
      new Promise<void>((done, fail) => {
        const request = factory.open(name, version);
        request.onupgradeneeded = () => request.result.createObjectStore("something-else");
        request.onsuccess = () => {
          request.result.close();
          done();
        };
        request.onerror = () => fail(request.error);
      });
    await wrongShape(hostFactory, BROWSER_HOST_PIN_DATABASE_NAME, BROWSER_HOST_PIN_STORAGE_VERSION);
    expect(await resolve()).toEqual({ mode: "refuse", reason: "pin_storage_error" });

    hostFactory = new IDBFactory();
    await seedPin();
    await bindHostId();
    deviceFactory = new IDBFactory();
    await wrongShape(
      deviceFactory,
      BROWSER_DEVICE_IDENTITY_DATABASE_NAME,
      BROWSER_DEVICE_IDENTITY_STORAGE_VERSION,
    );
    expect(await resolve()).toEqual({
      mode: "refuse",
      reason: "browser_identity_unavailable",
      cause: "identity_unreadable",
    });
  });

  test("a device-key database newer than this code is corrupt, not a read to retry for ever", async () => {
    await seedPin();
    await bindHostId();
    await new Promise<void>((done, fail) => {
      const request = deviceFactory.open(
        BROWSER_DEVICE_IDENTITY_DATABASE_NAME,
        BROWSER_DEVICE_IDENTITY_STORAGE_VERSION + 1,
      );
      request.onsuccess = () => {
        request.result.close();
        done();
      };
      request.onerror = () => fail(request.error);
    });
    expect(await resolve()).toEqual({
      mode: "refuse",
      reason: "browser_identity_unavailable",
      cause: "identity_unreadable",
    });
  });

  test("non-secure context (no WebCrypto) => unpinned, never refuse", async () => {
    // A pin can never have been approved in an origin without WebCrypto, so
    // there is nothing to downgrade from; refusing would break all traffic.
    await seedPin();
    await bindHostId();
    const realCrypto = globalThis.crypto;
    Object.defineProperty(globalThis, "crypto", {
      value: { getRandomValues: realCrypto.getRandomValues?.bind(realCrypto) },
      configurable: true,
    });
    try {
      const decision = await resolve();
      expect(decision.mode).toBe("unpinned");
    } finally {
      Object.defineProperty(globalThis, "crypto", { value: realCrypto, configurable: true });
    }
  });

  test("signed capability.assertActive throws once the trust epoch ends", async () => {
    await seedPin();
    await seedDeviceIdentity();
    let active = true;
    const decision = await resolve({ isActive: () => active });
    expect(decision.mode).toBe("signed");
    if (decision.mode !== "signed") throw new Error("unreachable");
    expect(() => decision.capability.assertActive()).not.toThrow();
    active = false;
    expect(() => decision.capability.assertActive()).toThrow();
  });
});
