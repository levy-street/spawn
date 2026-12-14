// @ts-nocheck -- focused browser API fakes; production code remains fully type-checked.
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { QueryClient } from "@tanstack/react-query";

/** Poll until `cond` holds (deadline-bounded) — fixed sleeps flake on loaded
 * CI runners when a 5ms client timeout races an 8ms wall-clock nap. */
async function waitFor(cond: () => boolean, deadlineMs = 500): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!cond() && Date.now() < deadline) await Bun.sleep(2);
}

import { IDBFactory } from "fake-indexeddb";
import { loadOrCreateBrowserDeviceIdentity } from "./browser-device-identity";
import { approveBrowserHostPin, resolveActiveBrowserHostPin } from "./browser-host-pins";
import { fetchCarriedEndorsements } from "./carried-endorsements";
import {
  CHANNEL_REQUEST_BUDGET,
  CHANNEL_ROTATE_AFTER_REQUESTS,
  CONSUMER_REFUSED_MESSAGE,
  HOST_CONTROL_PROTOCOL,
  HOST_FULL_MESSAGE,
  HostControlClient,
  RTC_ABANDON_REASONS,
  RTC_ABANDON_STAGES,
  RTC_STATUS_CODES_ACTED_ON,
  STORAGE_READ_RETRYING_MESSAGE,
} from "./hostControl";
import { resolveSignedRtcTrust } from "./signed-rtc-trust";
import {
  decodeEd25519PublicKeyWire,
  ed25519PublicKeyFingerprint,
  exportEd25519PublicKeyWire,
  generateEd25519IdentityKeyPair,
  signSignedSignalTranscript,
} from "./signed-signal";
import { signRtcSignalWire } from "./signed-signal-wire";
import { backoffDelay } from "./ws";

class FakeDataChannel {
  label: string;
  readyState = "open";
  sent: string[] = [];
  bufferedAmount = 0;
  closed = false;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  throwOnCancel = false;

  constructor(label: string) {
    this.label = label;
  }

  send(value: string) {
    if (this.throwOnCancel && JSON.parse(value).type === "cancel") {
      throw new Error("channel closed during cancellation");
    }
    this.sent.push(value);
  }

  close() {
    this.closed = true;
  }

  receive(value: string) {
    this.onmessage?.({ data: value });
  }
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  connectionState = "connected";
  remoteDescription = null;
  onicecandidate = null;
  onconnectionstatechange = null;
  channel = null;
  config;
  restartIceCalls = 0;
  setConfigurationCalls = [];
  offerOptions = [];

  constructor(config) {
    this.config = config;
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label: string) {
    this.channel = new FakeDataChannel(label);
    return this.channel;
  }

  async createOffer(options) {
    this.offerOptions.push(options);
    return { type: "offer", sdp: "v=0\r\n" };
  }

  async setLocalDescription() {}

  async setRemoteDescription(value) {
    this.remoteDescription = value;
  }

  async addIceCandidate() {}

  setConfiguration(config) {
    this.config = { ...this.config, ...config };
    this.setConfigurationCalls.push(config);
  }

  restartIce() {
    this.restartIceCalls += 1;
  }

  close() {}
}

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  protocol = "spawn.host.v1";
  sent: string[] = [];
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;
  closeCalls = [];

  constructor(
    readonly url: string,
    readonly subprotocol: string,
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(value: string) {
    this.sent.push(value);
  }

  close(code, reason) {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  receive(value) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  receiveRaw(value: string) {
    this.onmessage?.({ data: value });
  }
}

const hostId = "00000000-0000-4000-8000-000000000001";
const destinationHostId = "00000000-0000-4000-8000-000000000002";
const metadata = {
  scope_type: "host",
  scope_id: hostId,
  protocol: HOST_CONTROL_PROTOCOL,
  protocol_version: 1,
};

async function readyClient(options = {}, clientHostId = hostId, capabilities = ["ping"]) {
  const clientMetadata = { ...metadata, scope_id: clientHostId };
  const client = new HostControlClient(clientHostId, options);
  client.connect();
  const ws = FakeWebSocket.instances.at(-1);
  ws.onopen?.();
  ws.receive({
    type: "rtc.config",
    enabled: true,
    ice_servers: [{ urls: ["turn:relay.example"] }],
    ice_transport_policy: "relay",
    ...clientMetadata,
  });
  await Promise.resolve();
  await Promise.resolve();
  const pc = FakePeerConnection.instances.at(-1);
  const offer = JSON.parse(ws.sent.at(-1));
  pc.channel.onopen?.();
  pc.channel.receive(
    JSON.stringify({
      version: 1,
      type: "hello",
      protocol: HOST_CONTROL_PROTOCOL,
      capabilities,
    }),
  );
  return { client, ws, pc, offer };
}

function framesOf(channel, type) {
  return channel.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === type);
}

async function signedRtcTrust() {
  const browser = await generateEd25519IdentityKeyPair();
  const host = await generateEd25519IdentityKeyPair();
  const browserPublicKeyWire = await exportEd25519PublicKeyWire(browser.publicKey);
  const hostPublicKeyWire = await exportEd25519PublicKeyWire(host.publicKey);
  return {
    browser,
    browserPublicKeyWire,
    host,
    hostPublicKeyWire,
    trust: {
      browserPublicKeyWire,
      hostPublicKeyWire,
      assertActive: () => {},
      signOffer: (input) =>
        signRtcSignalWire(
          {
            publicKeyWire: browserPublicKeyWire,
            sign: (transcript) => signSignedSignalTranscript(browser.privateKey, transcript),
          },
          input,
        ),
    },
  };
}

async function waitForSentFrame(ws, type) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const frame = ws.sent.map((value) => JSON.parse(value)).find((value) => value.type === type);
    if (frame) return frame;
    await Bun.sleep(1);
  }
  throw new Error(`timed out waiting for ${type}`);
}

async function startedTransfer(destinationOptions = {}) {
  const source = await readyClient();
  const destination = await readyClient(destinationOptions, destinationHostId);
  const transferring = source.client.transferFileTo(
    destination.client,
    "/source/notes.txt",
    "/destination",
  );
  const readRequest = JSON.parse(source.pc.channel.sent.at(-1));
  source.pc.channel.receive(
    JSON.stringify({
      version: 1,
      type: "response",
      request_id: readRequest.request_id,
      ok: true,
      result: {
        stream_id: "source-stream",
        path: "/source/notes.txt",
        name: "notes.txt",
        length: 3,
        sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    }),
  );
  await Bun.sleep(1);
  const writeRequest = destination.pc.channel.sent
    .map((frame) => JSON.parse(frame))
    .find((frame) => frame.operation === "fs.write.begin");
  destination.pc.channel.receive(
    JSON.stringify({
      version: 1,
      type: "response",
      request_id: writeRequest.request_id,
      ok: true,
      result: { stream_id: "destination-stream" },
    }),
  );
  await Bun.sleep(1);
  return { source, destination, transferring };
}

async function startedEmptyWrite(options = {}, signal?: AbortSignal) {
  const endpoint = await readyClient(options);
  const writing = endpoint.client.writeStream(
    new Blob([]).stream(),
    {
      dir: "/private",
      name: "empty.bin",
      length: 0,
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    signal,
  );
  const begin = endpoint.pc.channel.sent
    .map((frame) => JSON.parse(frame))
    .find((frame) => frame.operation === "fs.write.begin");
  endpoint.pc.channel.receive(
    JSON.stringify({
      version: 1,
      type: "response",
      request_id: begin.request_id,
      ok: true,
      result: { stream_id: "indeterminate-write" },
    }),
  );
  await Bun.sleep(2);
  expect(framesOf(endpoint.pc.channel, "stream.end")).toHaveLength(1);
  return { ...endpoint, writing };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakePeerConnection.instances = [];
  globalThis.WebSocket = FakeWebSocket;
  globalThis.RTCPeerConnection = FakePeerConnection;
  const fakeWindow = new EventTarget();
  fakeWindow.location = { protocol: "https:", host: "spawn.test" };
  globalThis.window = fakeWindow;
  const fakeDocument = new EventTarget();
  fakeDocument.visibilityState = "visible";
  globalThis.document = fakeDocument;
});

afterEach(() => {
  for (const ws of FakeWebSocket.instances) ws.onclose = null;
});

describe("HostControlClient", () => {
  test.each([
    { version: 1, supportsSessions: true, families: 0 },
    { version: 2, supportsSessions: true, families: 0 },
    { version: 2, supportsSessions: false, families: 0 },
    // Past 64 names the old parser emptied the set, `session.transport.v1`
    // went with it, and a working host was told to update its daemon.
    { version: 2, supportsSessions: true, families: 70 },
  ])("signed host handshake %o applies authenticated SDP and required capabilities", async ({
    version,
    supportsSessions,
    families,
  }) => {
    const signed = await signedRtcTrust();
    const client = new HostControlClient(hostId, {
      deviceConnection: version === 2,
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
    });
    client.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...metadata,
      protocol_version: version,
    });
    const offer = await waitForSentFrame(ws, "rtc.offer");
    expect(offer).toHaveProperty("signed_envelope");
    expect(offer).not.toHaveProperty("sdp");

    const verifiedSdp = "v=0\r\ns=verified-host-control\r\na=fingerprint:sha-256 11:22\r\n";
    const rawRelaySdp = "v=0\r\ns=hostile-relay\r\na=fingerprint:sha-256 AA:BB\r\n";
    const signedEnvelope = await signRtcSignalWire(
      {
        publicKeyWire: signed.hostPublicKeyWire,
        sign: (transcript) => signSignedSignalTranscript(signed.host.privateKey, transcript),
      },
      {
        protocol: HOST_CONTROL_PROTOCOL,
        transcript: {
          signalKind: "answer",
          protocolVersion: version,
          sessionId: offer.session_id,
          scopeType: "host",
          scopeId: hostId,
          senderRole: "daemon",
          intendedPeerPublicKey: decodeEd25519PublicKeyWire(signed.browserPublicKeyWire),
          sdp: verifiedSdp,
        },
      },
    );
    const pc = FakePeerConnection.instances.at(-1);
    ws.receive({
      type: "rtc.answer",
      session_id: offer.session_id,
      signed_envelope: signedEnvelope,
      sdp: rawRelaySdp,
      ...metadata,
      protocol_version: version,
      binding_nonce: "c".repeat(32),
      binding_generation: 9,
    });
    await waitFor(() => pc.remoteDescription !== null);

    expect(pc.remoteDescription).toEqual({ type: "answer", sdp: verifiedSdp });
    expect(pc.remoteDescription.sdp).not.toBe(rawRelaySdp);
    if (version === 2) {
      pc.channel.onopen?.();
      pc.channel.receive(
        JSON.stringify({
          version: 1,
          type: "hello",
          protocol: HOST_CONTROL_PROTOCOL,
          capabilities: [
            ...Array.from({ length: families }, (_, index) => `family${index}.v1`),
            supportsSessions ? "session.transport.v1" : "ping",
          ],
        }),
      );
      if (!supportsSessions) {
        expect(client.getState()).not.toBe("ready");
        expect(client.getConnectionError()).toContain("Update SPAWN D");
        expect(pc.channel.closed).toBe(true);
        client.close();
        return;
      }
      expect(client.getState()).toBe("ready");
      pc.connectionState = "disconnected";
      window.dispatchEvent(new Event("online"));
      await waitFor(() => ws.sent.some((frame) => JSON.parse(frame).ice_restart === true));
      const restart = ws.sent
        .map((frame) => JSON.parse(frame))
        .find((frame) => frame.ice_restart === true);
      expect(restart).toMatchObject({
        session_id: offer.session_id,
        protocol_version: 2,
        binding_nonce: "c".repeat(32),
        binding_generation: 9,
        signed_envelope: expect.any(String),
      });
      expect(restart).not.toHaveProperty("sdp");
      expect(FakePeerConnection.instances).toHaveLength(1);
      pc.connectionState = "connected";
      pc.onconnectionstatechange?.();
      expect(client.getState()).toBe("ready");
    }
    client.close();
  });

  test("signed HostControl tears down stripped answers without legacy fallback", async () => {
    const signed = await signedRtcTrust();
    const client = new HostControlClient(hostId, {
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
    });
    client.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({ type: "rtc.config", enabled: true, ...metadata });
    const offer = await waitForSentFrame(ws, "rtc.offer");
    const pc = FakePeerConnection.instances.at(-1);
    ws.receive({
      type: "rtc.answer",
      session_id: offer.session_id,
      sdp: "v=0\r\ns=unsigned-fallback\r\n",
      ...metadata,
    });
    await Bun.sleep(5);

    expect(pc.remoteDescription).toBeNull();
    expect(pc.channel.closed).toBe(true);
    client.close();
  });

  test("signed HostControl buffers ICE and ignores a raw answer before the offer arms", async () => {
    // Reproduce the pre-arm race: a signed generation is selected, but the
    // signing round-trip has not finished, so signedRtcSession is not yet set.
    // A server that learns the session id early and returns a raw answer here
    // must NOT get its fingerprint applied via a legacy setRemoteDescription.
    const signed = await signedRtcTrust();
    let capturedSessionId: string | null = null;
    let reachSigning: () => void;
    const signingReached = new Promise<void>((resolve) => {
      reachSigning = resolve;
    });
    let releaseSigning: () => void;
    const signingGate = new Promise<void>((resolve) => {
      releaseSigning = resolve;
    });
    const capability = {
      ...signed.trust,
      signOffer: async (input) => {
        capturedSessionId = input.transcript.sessionId;
        reachSigning();
        await signingGate;
        return signed.trust.signOffer(input);
      },
    };
    const client = new HostControlClient(hostId, {
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability }),
    });
    client.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...metadata,
    });

    // Wait until we are inside the signing boundary: offer gathered, but the
    // signed session is not yet armed. This is the exact vulnerable window.
    await signingReached;
    const pc = FakePeerConnection.instances.at(-1);
    expect(capturedSessionId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    // (b) Locally-gathered ICE must be buffered, not emitted, before the offer:
    // emitting it would disclose the session id ahead of the signed envelope.
    pc.onicecandidate?.({
      candidate: { toJSON: () => ({ candidate: "candidate:host", sdpMid: "0", sdpMLineIndex: 0 }) },
    });
    expect(framesOf(ws, "rtc.candidate")).toHaveLength(0);
    expect(framesOf(ws, "rtc.offer")).toHaveLength(0);

    // (a) A raw answer arriving in the window is ignored — never applied and
    // never allowed to tear the generation into an unpinned reconnect.
    ws.receive({
      type: "rtc.answer",
      session_id: capturedSessionId,
      sdp: "v=0\r\ns=hostile-race\r\na=fingerprint:sha-256 AA:BB\r\n",
      ...metadata,
    });
    await Bun.sleep(2);
    expect(pc.remoteDescription).toBeNull();
    expect(pc.channel.closed).toBe(false);

    // Arm the signed offer: now the offer and the buffered candidate flow, both
    // bound to the same session id, and the raw answer still never took effect.
    releaseSigning();
    const offer = await waitForSentFrame(ws, "rtc.offer");
    expect(offer).toHaveProperty("signed_envelope");
    expect(offer).not.toHaveProperty("sdp");
    expect(offer.session_id).toBe(capturedSessionId);
    const candidateFrame = await waitForSentFrame(ws, "rtc.candidate");
    expect(candidateFrame.session_id).toBe(capturedSessionId);
    expect(pc.remoteDescription).toBeNull();
    client.close();
  });

  test("creates a host-bound TURN-only channel and completes a bound ping", async () => {
    const { client, pc, offer } = await readyClient();
    expect(pc.channel.label).toBe(HOST_CONTROL_PROTOCOL);
    expect(pc.config.iceTransportPolicy).toBe("relay");
    expect(offer).toMatchObject({ type: "rtc.offer", ...metadata });
    expect(client.getState()).toBe("ready");

    const ping = client.ping();
    const request = JSON.parse(pc.channel.sent.at(-1));
    expect(request.operation).toBe("ping");
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { pong: true },
      }),
    );
    await expect(ping).resolves.toEqual({ pong: true });
    client.close();
  });

  test("returns one directory page at a time and advances only on an explicit cursor", async () => {
    const { client, pc } = await readyClient();
    const first = client.list("/private");
    const firstRequest = JSON.parse(pc.channel.sent.at(-1));
    expect(firstRequest).toMatchObject({
      operation: "fs.list",
      payload: { path: "/private", cursor: 0 },
    });
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: firstRequest.request_id,
        ok: true,
        result: {
          path: "/private",
          home_dir: "/private",
          entries: [{ name: "first", path: "/private/first", kind: "file", is_dir: false }],
          next_cursor: 1,
        },
      }),
    );
    await expect(first).resolves.toMatchObject({
      entries: [expect.objectContaining({ name: "first" })],
      next_cursor: 1,
    });
    expect(
      pc.channel.sent
        .map((frame) => JSON.parse(frame))
        .filter((frame) => frame.operation === "fs.list"),
    ).toHaveLength(1);

    const second = client.listPage("/private", 1);
    const secondRequest = JSON.parse(pc.channel.sent.at(-1));
    expect(secondRequest.payload.cursor).toBe(1);
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: secondRequest.request_id,
        ok: true,
        result: { path: "/private", home_dir: "/private", entries: [], next_cursor: null },
      }),
    );
    await expect(second).resolves.toMatchObject({ entries: [], next_cursor: null });
    client.close();
  });

  test("times out with a cancellation frame and rejects malformed replies", async () => {
    const first = await readyClient();
    const timedOut = first.client.ping({ timeoutMs: 1 });
    const timedOutAssertion = expect(timedOut).rejects.toThrow("timed out");
    await Bun.sleep(5);
    await timedOutAssertion;
    expect(JSON.parse(first.pc.channel.sent.at(-1)).type).toBe("cancel");

    const abort = new AbortController();
    const aborted = first.client.ping({ signal: abort.signal });
    const abortedError = aborted.catch((error) => error);
    abort.abort();
    expect((await abortedError).name).toBe("AbortError");
    expect(JSON.parse(first.pc.channel.sent.at(-1)).type).toBe("cancel");
    first.client.close();

    const second = await readyClient();
    second.pc.channel.receive("not json");
    expect(second.pc.channel.closed).toBe(true);
    expect(second.client.getState()).not.toBe("ready");
    second.client.close();
  });

  test("ignores signaling metadata for another host", async () => {
    const client = new HostControlClient(hostId);
    client.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      ...metadata,
      scope_id: "00000000-0000-4000-8000-000000000002",
    });
    await Promise.resolve();
    expect(FakePeerConnection.instances).toHaveLength(0);
    client.close();
  });

  test("times out before an answer or hello and reconnects exactly once", async () => {
    const client = new HostControlClient(hostId, {
      connectTimeoutMs: 5,
      reconnectBaseDelayMs: 1,
    });
    client.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      ...metadata,
    });
    await waitFor(
      () => FakePeerConnection.instances[0].channel.closed && FakeWebSocket.instances.length === 2,
    );

    expect(FakePeerConnection.instances[0].channel.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(JSON.parse(ws.sent.at(-1)).type).toBe("rtc.close");
    client.close();

    FakeWebSocket.instances = [];
    FakePeerConnection.instances = [];
    const noHelloClient = new HostControlClient(hostId, {
      connectTimeoutMs: 5,
      reconnectBaseDelayMs: 1,
    });
    noHelloClient.connect();
    const noHelloWs = FakeWebSocket.instances.at(-1);
    noHelloWs.onopen?.();
    noHelloWs.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      ...metadata,
    });
    await Promise.resolve();
    await Promise.resolve();
    const noHelloPc = FakePeerConnection.instances.at(-1);
    const noHelloOffer = JSON.parse(noHelloWs.sent.at(-1));
    noHelloWs.receive({
      type: "rtc.answer",
      session_id: noHelloOffer.session_id,
      sdp: "v=0\r\nanswer",
      ...metadata,
    });
    noHelloPc.channel.onopen?.();
    await waitFor(() => noHelloPc.channel.closed && FakeWebSocket.instances.length === 2);
    expect(noHelloPc.channel.closed).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
    noHelloClient.close();
  });

  test("attempt deadline covers a websocket that never opens or never receives config", async () => {
    const neverOpen = new HostControlClient(hostId, {
      connectTimeoutMs: 5,
      reconnectBaseDelayMs: 1,
    });
    neverOpen.connect();
    await waitFor(() => FakeWebSocket.instances.length === 2);
    expect(FakeWebSocket.instances).toHaveLength(2);
    neverOpen.close();

    FakeWebSocket.instances = [];
    FakePeerConnection.instances = [];
    const noConfig = new HostControlClient(hostId, {
      connectTimeoutMs: 5,
      reconnectBaseDelayMs: 1,
    });
    noConfig.connect();
    FakeWebSocket.instances[0].onopen?.();
    await waitFor(() => FakeWebSocket.instances.length === 2);
    expect(FakeWebSocket.instances).toHaveLength(2);
    noConfig.close();
  });

  test("null and primitive signaling or control JSON close and reconnect cleanly", async () => {
    for (const value of [null, 7, "primitive"]) {
      FakeWebSocket.instances = [];
      FakePeerConnection.instances = [];
      const signaling = await readyClient({ reconnectBaseDelayMs: 1 });
      signaling.ws.receive(value);
      await Bun.sleep(5);
      expect(signaling.pc.channel.closed).toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(2);
      signaling.client.close();
    }

    for (const raw of ["null", "7", JSON.stringify("primitive")]) {
      FakeWebSocket.instances = [];
      FakePeerConnection.instances = [];
      const control = await readyClient({ reconnectBaseDelayMs: 1 });
      control.pc.channel.receive(raw);
      await Bun.sleep(5);
      expect(control.pc.channel.closed).toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(2);
      control.client.close();
    }
  });

  test("a config frame does not reset websocket backoff after an unavailable host", async () => {
    // The server sends rtc.config the moment it accepts a socket, daemon or no
    // daemon, so it proves nothing about the host (#176).
    jest.useFakeTimers();
    try {
      const client = new HostControlClient(hostId, {
        connectTimeoutMs: 1000,
        reconnectBaseDelayMs: 20,
        reconnectRandom: () => 0.5,
      });
      client.connect();
      const firstWs = FakeWebSocket.instances[0];
      firstWs.onopen?.();
      firstWs.receive({
        type: "rtc.config",
        enabled: true,
        ice_servers: [],
        ice_transport_policy: "all",
        ...metadata,
      });
      await Promise.resolve();
      await Promise.resolve();
      const firstOffer = JSON.parse(firstWs.sent.at(-1));
      firstWs.receive({
        type: "rtc.status",
        session_id: firstOffer.session_id,
        status: "unavailable",
        ...metadata,
      });
      jest.advanceTimersByTime(25);
      expect(FakeWebSocket.instances).toHaveLength(2);

      const secondWs = FakeWebSocket.instances[1];
      secondWs.onopen?.();
      secondWs.receive({
        type: "rtc.config",
        enabled: true,
        ice_servers: [],
        ice_transport_policy: "all",
        ...metadata,
      });
      await Promise.resolve();
      await Promise.resolve();
      const secondOffer = JSON.parse(secondWs.sent.at(-1));
      secondWs.receive({
        type: "rtc.status",
        session_id: secondOffer.session_id,
        status: "unavailable",
        ...metadata,
      });
      // The second failure waits twice as long (40 ms), config frame or not.
      jest.advanceTimersByTime(25);
      expect(FakeWebSocket.instances).toHaveLength(2);
      jest.advanceTimersByTime(20);
      expect(FakeWebSocket.instances).toHaveLength(3);
      client.close();
    } finally {
      jest.useRealTimers();
    }
  });

  test("channel, daemon, and browser loss each schedule only one reconnect", async () => {
    const first = await readyClient({ reconnectBaseDelayMs: 1 });
    const closeHandler = first.pc.channel.onclose;
    closeHandler?.();
    closeHandler?.();
    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(2);
    first.client.close();

    FakeWebSocket.instances = [];
    FakePeerConnection.instances = [];
    const second = await readyClient({ reconnectBaseDelayMs: 1 });
    second.ws.receive({
      type: "rtc.status",
      session_id: second.offer.session_id,
      status: "unavailable",
      ...metadata,
    });
    second.ws.receive({
      type: "rtc.status",
      session_id: second.offer.session_id,
      status: "failed",
      ...metadata,
    });
    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(2);
    second.client.close();

    FakeWebSocket.instances = [];
    FakePeerConnection.instances = [];
    const third = await readyClient({ reconnectBaseDelayMs: 1 });
    const wsCloseHandler = third.ws.onclose;
    wsCloseHandler?.();
    wsCloseHandler?.();
    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(2);
    third.client.close();
  });

  test("a refused offer is remembered; another offer's refusal and a lost host are not", async () => {
    const first = await readyClient({ reconnectBaseDelayMs: 1_000 });
    expect(first.client.getOfferFailedAt()).toBe(0);
    first.ws.receive({
      type: "rtc.status",
      session_id: crypto.randomUUID(),
      status: "failed",
      ...metadata,
    });
    expect(first.client.getOfferFailedAt()).toBe(0);
    const before = Date.now();
    first.ws.receive({
      type: "rtc.status",
      session_id: first.offer.session_id,
      status: "failed",
      ...metadata,
    });
    expect(first.client.getOfferFailedAt()).toBeGreaterThanOrEqual(before);
    first.client.close();

    FakeWebSocket.instances = [];
    FakePeerConnection.instances = [];
    const second = await readyClient({ reconnectBaseDelayMs: 1_000 });
    second.ws.receive({
      type: "rtc.status",
      session_id: second.offer.session_id,
      status: "unavailable",
      ...metadata,
    });
    expect(second.client.getOfferFailedAt()).toBe(0);
    second.client.close();
  });

  test("a protocol-required close is terminal without becoming a trust refusal", async () => {
    const client = new HostControlClient(hostId, { reconnectBaseDelayMs: 1 });
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.onopen?.();
    ws.onclose?.({ code: 4003 });

    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(client.getState()).toBe("error");
    expect(client.getTerminalReason()).toBe("protocol_required");
    expect(client.getSignedRtcRefusal()).toBeNull();
    client.close();
  });

  test("an unreadable device key is a visible error that keeps retrying, not a silent stop", async () => {
    const signed = await signedRtcTrust();
    let resolutions = 0;
    const client = new HostControlClient(hostId, {
      deviceConnection: true,
      reconnectBaseDelayMs: 1,
      reconnectRandom: () => 0,
      resolveSignedRtcTrust: async () =>
        ++resolutions === 1 ? { mode: "unpinned" } : { mode: "signed", capability: signed.trust },
    });
    client.connect();
    const config = {
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...metadata,
      protocol_version: 2,
    };
    const first = FakeWebSocket.instances.at(-1);
    first.onopen?.();
    first.receive(config);
    await waitFor(() => client.getState() === "error");
    expect(client.getConnectionError()).toBe(STORAGE_READ_RETRYING_MESSAGE);
    expect(client.getTerminalReason()).toBeNull();

    // It retries on a fresh socket instead of stopping for good.
    await waitFor(() => FakeWebSocket.instances.at(-1) !== first);
    const current = FakeWebSocket.instances.at(-1);
    current.onopen?.();
    current.receive(config);
    const offer = await waitForSentFrame(current, "rtc.offer");
    expect(offer).toHaveProperty("signed_envelope");
    expect(client.getConnectionError()).toBeNull();
    client.close();
  });

  describe("a failed read of this device's saved keys", () => {
    // The real trust resolver over IndexedDB that fails some opens, as WebKit's
    // does after a sleep ("Connection to Indexed Database server lost") and
    // then reads fine: a host this device approved and bound, a device key.
    const account = "00000000-0000-4000-8000-0000000000ab";
    const origin = "https://spawn.example";
    const hostKey = "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw";
    const v2Config = {
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...metadata,
      protocol_version: 2,
    };
    let hostFactory: IDBFactory;
    let deviceFactory: IDBFactory;

    function failing(factory: IDBFactory, failures: number) {
      return {
        open: (...args) => {
          if (failures-- > 0)
            throw new DOMException("Connection to Indexed Database server lost", "UnknownError");
          return factory.open(...args);
        },
      } as unknown as IDBFactory;
    }

    async function approvedHost() {
      hostFactory = new IDBFactory();
      deviceFactory = new IDBFactory();
      const pins = { indexedDBFactory: hostFactory, now: () => 1_000 };
      await approveBrowserHostPin(
        {
          accountId: account,
          origin,
          hostPublicKey: hostKey,
          hostFingerprint: await ed25519PublicKeyFingerprint(hostKey),
        },
        pins,
      );
      await resolveActiveBrowserHostPin(
        { accountId: account, origin, hostId, claimedHostPublicKey: hostKey },
        pins,
      );
      await loadOrCreateBrowserDeviceIdentity(account, { indexedDBFactory: deviceFactory });
    }

    function ownerClient({ pinFailures = 0, deviceFailures = 0 }) {
      const pins = { indexedDBFactory: failing(hostFactory, pinFailures), now: () => 1_000 };
      const devices = { indexedDBFactory: failing(deviceFactory, deviceFailures) };
      return new HostControlClient(hostId, {
        deviceConnection: true,
        reconnectBaseDelayMs: 1,
        reconnectRandom: () => 0,
        resolveSignedRtcTrust: () =>
          resolveSignedRtcTrust({
            accountId: account,
            hostId,
            origin,
            claimedHostPublicKey: hostKey,
            isActive: () => true,
            hostPinStorage: pins,
            deviceIdentityStorage: devices,
          }),
      });
    }

    test.each([
      ["saved host approvals", { pinFailures: 1 }, "pins_unreadable"],
      ["device key", { deviceFailures: 1 }, "identity_unreadable"],
    ])("of its %s refuses that attempt, sends no offer, and retries instead of refusing the host for good", async (_what, failures, reason) => {
      await approvedHost();
      const client = ownerClient(failures);
      client.connect();
      const first = FakeWebSocket.instances.at(-1);
      first.onopen?.();
      first.receive(v2Config);
      await waitFor(() => client.getState() === "error");
      // A refusal for this attempt: nothing went out but the abandon frame.
      const sent = first.sent.map((frame) => JSON.parse(frame));
      expect(sent.filter((frame) => frame.type === "rtc.offer")).toEqual([]);
      expect(sent.find((frame) => frame.type === "rtc.abandon")).toMatchObject({
        reason,
        stage: "trust",
      });
      // ...but not a verdict: said, and retried on the backoff.
      expect(client.getSignedRtcRefusal()).toBeNull();
      expect(client.getConnectionError()).toBe(STORAGE_READ_RETRYING_MESSAGE);
      await waitFor(() => FakeWebSocket.instances.at(-1) !== first);
      const next = FakeWebSocket.instances.at(-1);
      expect(next).not.toBe(first);
      // The store reads again, and the next attempt connects signed.
      next.onopen?.();
      next.receive(v2Config);
      const offer = await waitForSentFrame(next, "rtc.offer");
      expect(offer).toHaveProperty("signed_envelope");
      expect(client.getConnectionError()).toBeNull();
      client.close();
    });
  });

  test("a 1008 close is terminal and surfaces the signed-out state", async () => {
    const client = new HostControlClient(hostId, { reconnectBaseDelayMs: 1 });
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.onopen?.();
    ws.onclose?.({ code: 1008 });

    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(client.getState()).toBe("unauthorized");
    client.close();
  });

  test("arms the host watchdog only after the first server ping", async () => {
    const client = new HostControlClient(hostId, { watchdogMs: 5 });
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.onopen?.();
    await Bun.sleep(8);
    expect(ws.closeCalls).toHaveLength(0);

    ws.receive({ type: "ping", ts: 42 });
    expect(JSON.parse(ws.sent.at(-1))).toEqual({ type: "pong", ts: 42 });
    await waitFor(() => ws.closeCalls.some((call) => call.code === 4008));
    client.close();
  });

  test("resumes a healthy data channel after signalling reconnect without a new offer", async () => {
    const first = await readyClient({
      reconnectBaseDelayMs: 1,
      reconnectRandom: () => 0.5,
      resumeTimeoutMs: 10,
    });
    const binding = {
      binding_nonce: "a".repeat(32),
      binding_generation: 7,
    };
    first.ws.receive({
      type: "rtc.status",
      session_id: first.offer.session_id,
      status: "connected",
      ...binding,
      ...metadata,
    });
    first.ws.onclose?.({ code: 1012 });
    await waitFor(() => FakeWebSocket.instances.length === 2);
    const resumedWs = FakeWebSocket.instances[1];
    resumedWs.onopen?.();
    resumedWs.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      ...metadata,
    });
    const resume = await waitForSentFrame(resumedWs, "rtc.resume");
    expect(resume).toMatchObject({
      session_id: first.offer.session_id,
      ...binding,
    });
    expect(FakePeerConnection.instances).toHaveLength(1);
    resumedWs.receive({
      type: "rtc.status",
      session_id: first.offer.session_id,
      status: "resumed",
      ...binding,
      ...metadata,
    });
    await Bun.sleep(15);
    expect(FakePeerConnection.instances).toHaveLength(1);
    first.client.close();
  });

  test("falls back to a fresh offer when rtc.resume is ignored", async () => {
    const first = await readyClient({
      reconnectBaseDelayMs: 1,
      reconnectRandom: () => 0.5,
      resumeTimeoutMs: 5,
    });
    first.ws.receive({
      type: "rtc.status",
      session_id: first.offer.session_id,
      status: "connected",
      binding_nonce: "b".repeat(32),
      binding_generation: 8,
      ...metadata,
    });
    first.ws.onclose?.({ code: 1012 });
    await waitFor(() => FakeWebSocket.instances.length === 2);
    const resumedWs = FakeWebSocket.instances[1];
    resumedWs.onopen?.();
    resumedWs.receive({ type: "rtc.config", enabled: true, ice_servers: [], ...metadata });
    await waitForSentFrame(resumedWs, "rtc.resume");
    await waitFor(() => FakePeerConnection.instances.length === 2);
    const freshOffer = await waitForSentFrame(resumedWs, "rtc.offer");
    expect(freshOffer.session_id).not.toBe(first.offer.session_id);
    first.client.close();
  });

  test("rebuildPeer retires the old binding and offers a fresh peer on the same socket", async () => {
    const endpoint = await readyClient();
    const binding = { binding_nonce: "e".repeat(32), binding_generation: 11 };
    endpoint.ws.receive({
      type: "rtc.status",
      session_id: endpoint.offer.session_id,
      status: "connected",
      ...binding,
      ...metadata,
    });
    expect(endpoint.client.getState()).toBe("ready");
    const states: string[] = [];
    endpoint.client.subscribe((state) => states.push(state));

    expect(endpoint.client.rebuildPeer()).toBe(true);
    // Readiness ends at once, so every view on the old peer is retired ...
    expect(states).toContain("open");
    expect(endpoint.client.getState()).not.toBe("ready");
    // ... the server and daemon hear the old binding close ...
    const close = await waitForSentFrame(endpoint.ws, "rtc.close");
    expect(close).toMatchObject({ session_id: endpoint.offer.session_id, ...binding });
    // ... and a fresh peer is offered on the signalling socket already open.
    const offers = () => framesOf(endpoint.ws, "rtc.offer");
    await waitFor(() => offers().length === 2);
    const fresh = offers()[1];
    expect(FakePeerConnection.instances).toHaveLength(2);
    expect(fresh.session_id).not.toBe(endpoint.offer.session_id);
    expect(fresh).not.toHaveProperty("ice_restart");
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(endpoint.client.getConnectionGeneration()).toBe(fresh.session_id);

    // Not ready: nothing to replace, and a second call does not stack a peer.
    expect(endpoint.client.rebuildPeer()).toBe(false);
    expect(FakePeerConnection.instances).toHaveLength(2);
    endpoint.client.close();
  });

  test("rebuildPeer belongs to the connection's owner, never to a consumer of it", async () => {
    const shared = {
      getSnapshot: () => ({
        state: "ready",
        generation: "g",
        capabilities: [],
        refusal: null,
        trust: null,
      }),
      subscribe: () => () => {},
      createChannel: (label: string) => new FakeDataChannel(label),
      retry: () => {},
    };
    const consumer = new HostControlClient(hostId, { sharedConnection: shared });
    consumer.connect();
    expect(consumer.rebuildPeer()).toBe(false);
    consumer.close();
  });

  test("wake redials a silent socket instead of signalling into a corpse", async () => {
    // A sleep leaves the socket claiming OPEN with the TCP side gone: nothing
    // arrives, nothing fires onclose, and an ICE restart offered into it goes
    // nowhere. Wake must prove liveness by recency, not trust readyState.
    const endpoint = await readyClient({ silenceSuspectMs: 20, reconnectBaseDelayMs: 1 });
    endpoint.ws.receive({
      type: "rtc.status",
      session_id: endpoint.offer.session_id,
      status: "connected",
      binding_nonce: "d".repeat(32),
      binding_generation: 4,
      ...metadata,
    });
    endpoint.pc.connectionState = "disconnected";
    await Bun.sleep(30);
    const socketsBefore = FakeWebSocket.instances.length;
    window.dispatchEvent(new Event("online"));
    await waitFor(() => FakeWebSocket.instances.length === socketsBefore + 1);
    expect(endpoint.pc.restartIceCalls).toBe(0);
    expect(FakeWebSocket.instances.at(-1)).not.toBe(endpoint.ws);
    endpoint.client.close();
  });

  test("wake keeps the gentle ICE-restart path while the socket is provably live", async () => {
    const endpoint = await readyClient({ silenceSuspectMs: 60_000 });
    endpoint.ws.receive({
      type: "rtc.status",
      session_id: endpoint.offer.session_id,
      status: "connected",
      binding_nonce: "e".repeat(32),
      binding_generation: 5,
      ...metadata,
    });
    endpoint.pc.connectionState = "disconnected";
    const socketsBefore = FakeWebSocket.instances.length;
    window.dispatchEvent(new Event("online"));
    await waitFor(() => endpoint.pc.restartIceCalls === 1);
    expect(FakeWebSocket.instances.length).toBe(socketsBefore);
    endpoint.client.close();
  });

  test("wake restarts ICE on the binding, then rebuilds if recovery never connects", async () => {
    const endpoint = await readyClient({ iceRestartTimeoutMs: 5 });
    endpoint.ws.receive({
      type: "rtc.status",
      session_id: endpoint.offer.session_id,
      status: "connected",
      binding_nonce: "c".repeat(32),
      binding_generation: 9,
      ...metadata,
    });
    endpoint.pc.connectionState = "disconnected";
    window.dispatchEvent(new Event("online"));
    await waitFor(() => endpoint.pc.restartIceCalls === 1);
    const restartOffer = endpoint.ws.sent
      .map((frame) => JSON.parse(frame))
      .find((frame) => frame.type === "rtc.offer" && frame.ice_restart === true);
    expect(restartOffer).toMatchObject({
      session_id: endpoint.offer.session_id,
      binding_nonce: "c".repeat(32),
      binding_generation: 9,
      ice_restart: true,
    });
    expect(endpoint.pc.offerOptions.at(-1)).toEqual({ iceRestart: true });
    await waitFor(() => FakePeerConnection.instances.length === 2);
    endpoint.client.close();
  });

  test("queued callbacks from a replaced websocket cannot affect the current attempt", async () => {
    const client = new HostControlClient(hostId, {
      connectTimeoutMs: 1000,
      reconnectBaseDelayMs: 1,
    });
    client.connect();
    const oldWs = FakeWebSocket.instances[0];
    const staleOpen = oldWs.onopen;
    const staleMessage = oldWs.onmessage;
    const staleError = oldWs.onerror;
    const staleClose = oldWs.onclose;

    oldWs.onopen?.();
    staleClose?.();
    await Bun.sleep(5);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(oldWs.onopen).toBeNull();
    expect(oldWs.onmessage).toBeNull();
    expect(oldWs.onerror).toBeNull();
    expect(oldWs.onclose).toBeNull();

    const newWs = FakeWebSocket.instances[1];
    newWs.onopen?.();
    newWs.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      ...metadata,
    });
    await Promise.resolve();
    await Promise.resolve();
    const newPc = FakePeerConnection.instances.at(-1);
    newPc.channel.onopen?.();
    newPc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "hello",
        protocol: HOST_CONTROL_PROTOCOL,
        capabilities: ["ping"],
      }),
    );
    expect(client.getState()).toBe("ready");
    const newSocketSignals = newWs.sent.length;

    staleOpen?.();
    staleMessage?.({
      data: JSON.stringify({
        type: "rtc.config",
        enabled: true,
        ice_servers: [{ urls: ["turn:stale.example"] }],
        ice_transport_policy: "relay",
        ...metadata,
      }),
    });
    staleMessage?.({ data: "null" });
    staleError?.();
    staleClose?.();
    await Promise.resolve();
    await Promise.resolve();
    await Bun.sleep(2);

    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(newPc.channel.closed).toBe(false);
    expect(newWs.sent).toHaveLength(newSocketSignals);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(client.getState()).toBe("ready");
    client.close();
  });

  test("bounds pending requests and ignores a response with the wrong request id", async () => {
    const { client, pc } = await readyClient({ maxPendingRequests: 2, requestTimeoutMs: 1000 });
    const first = client.ping();
    const firstRequest = JSON.parse(pc.channel.sent.at(-1));
    const second = client.request("second");
    const secondRequest = JSON.parse(pc.channel.sent.at(-1));
    await expect(client.request("over-cap")).rejects.toThrow("Too many pending");

    let firstSettled = false;
    void first.finally(() => {
      firstSettled = true;
    });
    pc.channel.receive(
      JSON.stringify({ version: 1, type: "response", request_id: "wrong-id", ok: true }),
    );
    await Promise.resolve();
    expect(firstSettled).toBe(false);

    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: firstRequest.request_id,
        ok: true,
        result: { pong: true },
      }),
    );
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: secondRequest.request_id,
        ok: true,
        result: "second-result",
      }),
    );
    await expect(first).resolves.toEqual({ pong: true });
    await expect(second).resolves.toBe("second-result");
    client.close();
  });

  test("request timeout still settles when sending cancel fails", async () => {
    const { client, pc } = await readyClient();
    const request = client.ping({ timeoutMs: 1 });
    pc.channel.throwOnCancel = true;
    const assertion = expect(request).rejects.toThrow("timed out");
    await Bun.sleep(5);
    await assertion;
    client.close();
  });

  test("lost acknowledgements classify every dispatched ordinary mutation as outcome_unknown", async () => {
    const cases = [
      ["fs.mkdir", (client) => client.mkdir("/private/new")],
      ["fs.rename", (client) => client.rename("/private/old", "new")],
      ["fs.remove", (client) => client.remove("/private/old")],
    ];
    for (const [operation, mutate] of cases) {
      const { client, pc } = await readyClient({ reconnectBaseDelayMs: 1000 });
      const mutation = mutate(client);
      expect(JSON.parse(pc.channel.sent.at(-1)).operation).toBe(operation);
      const failed = mutation.catch((error) => error);
      pc.channel.onclose?.();
      await expect(failed).resolves.toMatchObject({
        name: "HostControlError",
        code: "outcome_unknown",
      });
      client.close();
    }
  });

  test("mutation timeout and abort are conservative only after dispatch", async () => {
    const timed = await readyClient();
    const timedOut = timed.client.mkdir("/private/new", { timeoutMs: 1 }).catch((error) => error);
    await Bun.sleep(5);
    await expect(timedOut).resolves.toMatchObject({ code: "outcome_unknown" });
    expect(JSON.parse(timed.pc.channel.sent.at(-1)).type).toBe("cancel");
    timed.client.close();

    const activeAbort = new AbortController();
    const active = await readyClient();
    const aborted = active.client
      .rename("/private/old", "new", false, { signal: activeAbort.signal })
      .catch((error) => error);
    expect(JSON.parse(active.pc.channel.sent.at(-1)).operation).toBe("fs.rename");
    activeAbort.abort();
    await expect(aborted).resolves.toMatchObject({ code: "outcome_unknown" });
    active.client.close();

    const preDispatchAbort = new AbortController();
    preDispatchAbort.abort();
    const before = await readyClient();
    const preDispatch = await before.client
      .remove("/private/old", false, { signal: preDispatchAbort.signal })
      .catch((error) => error);
    expect(preDispatch.name).toBe("AbortError");
    expect(preDispatch.code).not.toBe("outcome_unknown");
    expect(
      before.pc.channel.sent.some((frame) => JSON.parse(frame).operation === "fs.remove"),
    ).toBe(false);
    before.client.close();
  });

  test("read-only acknowledgement loss and explicit no-effect mutation errors stay definitive", async () => {
    const readOnly = await readyClient();
    const ping = readOnly.client.ping({ timeoutMs: 1 }).catch((error) => error);
    await Bun.sleep(5);
    const pingError = await ping;
    expect(pingError.code).toBeUndefined();
    expect(pingError.message).toContain("timed out");
    readOnly.client.close();

    const explicit = await readyClient();
    const mutation = explicit.client.mkdir("/private/new");
    const request = JSON.parse(explicit.pc.channel.sent.at(-1));
    explicit.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: false,
        error: { code: "already_exists", detail: "destination exists" },
      }),
    );
    await expect(mutation).rejects.toMatchObject({ code: "already_exists" });
    explicit.client.close();
  });

  test("propagates an explicit daemon outcome_unknown without retrying", async () => {
    const { client, pc } = await readyClient();
    const mutation = client.remove("/private/old");
    const request = JSON.parse(pc.channel.sent.at(-1));
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: false,
        error: {
          code: "outcome_unknown",
          detail: "filesystem mutation may have completed; reconcile host state before retrying",
        },
      }),
    );
    await expect(mutation).rejects.toMatchObject({ code: "outcome_unknown" });
    expect(
      pc.channel.sent.filter((frame) => JSON.parse(frame).operation === "fs.remove"),
    ).toHaveLength(1);
    client.close();
  });

  test("configured pending cap can lower but never raise the protocol maximum", async () => {
    const { client, pc } = await readyClient({
      maxPendingRequests: 1000,
      requestTimeoutMs: 1000,
    });
    const pending = Array.from({ length: 32 }, (_, index) =>
      client.request(`pending-${index}`).catch((error) => error),
    );
    expect(pc.channel.sent).toHaveLength(32);
    await expect(client.request("hard-cap")).rejects.toThrow("Too many pending");
    client.close();
    await Promise.all(pending);
  });

  test("streams a verified file with bounded acknowledgement flow", async () => {
    const { client, pc } = await readyClient();
    const opening = client.readFile("/private/notes.txt");
    const request = JSON.parse(pc.channel.sent.at(-1));
    const sha256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: {
          stream_id: "read-stream",
          path: "/private/notes.txt",
          name: "notes.txt",
          length: 5,
          sha256,
        },
      }),
    );
    const read = await opening;
    const reader = read.stream.getReader();
    const next = reader.read();
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "read-stream",
        sequence: 0,
        bytes_b64: btoa("hello"),
      }),
    );
    expect(new TextDecoder().decode((await next).value)).toBe("hello");
    await Promise.resolve();
    expect(pc.channel.sent.map((frame) => JSON.parse(frame))).toContainEqual(
      expect.objectContaining({ type: "stream.ack", stream_id: "read-stream", sequence: 1 }),
    );
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.end",
        stream_id: "read-stream",
        length: 5,
        sha256,
      }),
    );
    expect((await reader.read()).done).toBe(true);
    client.close();
  });

  test("accepts only the bounded late read window after cancellation and keeps the channel usable", async () => {
    const { client, pc } = await readyClient();
    const reading = client.readFile("/private/late.txt");
    const request = JSON.parse(pc.channel.sent.at(-1));
    const sha256 = "9c56cc51b374c3ba189210d5b6d4bf57790d351c96c47c02190ecf1e430635ab";
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: {
          stream_id: "late-read",
          path: "/private/late.txt",
          name: "late.txt",
          length: 8,
          sha256,
        },
      }),
    );
    const read = await reading;
    await read.stream.cancel("destination failed");
    expect(framesOf(pc.channel, "stream.cancel")).toContainEqual(
      expect.objectContaining({ stream_id: "late-read" }),
    );

    for (const [sequence, byte] of [..."abcdefgh"].entries()) {
      pc.channel.receive(
        JSON.stringify({
          version: 1,
          type: "stream.chunk",
          stream_id: "late-read",
          sequence,
          bytes_b64: btoa(byte),
        }),
      );
    }
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.end",
        stream_id: "late-read",
        length: 8,
        sha256,
      }),
    );
    expect(pc.channel.closed).toBe(false);

    const ping = client.ping();
    const pingRequest = JSON.parse(pc.channel.sent.at(-1));
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: pingRequest.request_id,
        ok: true,
        result: { pong: true },
      }),
    );
    await expect(ping).resolves.toEqual({ pong: true });
    client.close();
  });

  test("still closes on an unknown or replayed stream after cancellation drain", async () => {
    const { client, pc } = await readyClient();
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "unknown-stream",
        sequence: 0,
        bytes_b64: btoa("x"),
      }),
    );
    expect(pc.channel.closed).toBe(true);
    client.close();
  });

  test("rejects a read declaration that reuses a cancelled stream id", async () => {
    const { client, pc } = await readyClient();
    const sha256 = "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881";
    const firstOpening = client.readFile("/private/first.txt");
    const firstRequest = JSON.parse(pc.channel.sent.at(-1));
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: firstRequest.request_id,
        ok: true,
        result: {
          stream_id: "reused-read",
          path: "/private/first.txt",
          name: "first.txt",
          length: 1,
          sha256,
        },
      }),
    );
    const first = await firstOpening;
    await first.stream.cancel("caller stopped reading");

    const replayedOpening = client.readFile("/private/second.txt");
    const replayedRequest = JSON.parse(pc.channel.sent.at(-1));
    const oldSessionHandler = pc.channel.onmessage;
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: replayedRequest.request_id,
        ok: true,
        result: {
          stream_id: "reused-read",
          path: "/private/second.txt",
          name: "second.txt",
          length: 1,
          sha256,
        },
      }),
    );

    await expect(replayedOpening).rejects.toMatchObject({ code: "invalid_response" });
    expect(pc.channel.closed).toBe(true);
    oldSessionHandler?.({
      data: JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "reused-read",
        sequence: 0,
        bytes_b64: btoa("x"),
      }),
    });
    expect(framesOf(pc.channel, "stream.ack")).toHaveLength(0);
    client.close();
  });

  test("declares and commits a chunked verified write", async () => {
    const { client, pc } = await readyClient();
    const sha256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    const writing = client.writeStream(new Blob(["hello"]).stream(), {
      dir: "/private",
      name: "notes.txt",
      length: 5,
      sha256,
    });
    const begin = JSON.parse(pc.channel.sent.at(-1));
    expect(begin).toMatchObject({ operation: "fs.write.begin" });
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: begin.request_id,
        ok: true,
        result: { stream_id: "write-stream" },
      }),
    );
    await Bun.sleep(2);
    const frames = pc.channel.sent.map((frame) => JSON.parse(frame));
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "stream.chunk",
        stream_id: "write-stream",
        sequence: 0,
        bytes_b64: btoa("hello"),
      }),
    );
    expect(frames).toContainEqual(
      expect.objectContaining({ type: "stream.end", stream_id: "write-stream" }),
    );
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.committed",
        stream_id: "write-stream",
        path: "/private/notes.txt",
      }),
    );
    await expect(writing).resolves.toBe("/private/notes.txt");
    client.close();
  });

  test("write acknowledgement loss after stream.end is outcome_unknown", async () => {
    const closed = await startedEmptyWrite({ reconnectBaseDelayMs: 1000 });
    const lost = closed.writing.catch((error) => error);
    closed.pc.channel.onclose?.();
    await expect(lost).resolves.toMatchObject({ code: "outcome_unknown" });
    closed.client.close();

    const timed = await startedEmptyWrite({ streamTimeoutMs: 5 });
    const timedOut = timed.writing.catch((error) => error);
    await Bun.sleep(10);
    await expect(timedOut).resolves.toMatchObject({ code: "outcome_unknown" });
    expect(framesOf(timed.pc.channel, "stream.cancel")).toHaveLength(1);
    timed.client.close();

    const controller = new AbortController();
    const aborted = await startedEmptyWrite({}, controller.signal);
    const abortError = aborted.writing.catch((error) => error);
    controller.abort();
    await expect(abortError).resolves.toMatchObject({ code: "outcome_unknown" });
    aborted.client.close();
  });

  test("pre-commit write loss and explicit post-end errors retain their ordinary outcome", async () => {
    const preCommit = await readyClient({ reconnectBaseDelayMs: 1000 });
    const stalledInput = new ReadableStream({ pull: () => new Promise(() => {}) });
    const writing = preCommit.client.writeStream(stalledInput, {
      dir: "/private",
      name: "pending.bin",
      length: 1,
      sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    const begin = JSON.parse(preCommit.pc.channel.sent.at(-1));
    preCommit.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: begin.request_id,
        ok: true,
        result: { stream_id: "pre-commit-write" },
      }),
    );
    const preCommitError = writing.catch((error) => error);
    preCommit.pc.channel.onclose?.();
    await expect(preCommitError).resolves.toMatchObject({ code: "connection_closed" });
    preCommit.client.close();

    const explicit = await startedEmptyWrite();
    explicit.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.error",
        stream_id: "indeterminate-write",
        error: { code: "already_exists", detail: "destination exists" },
      }),
    );
    await expect(explicit.writing).rejects.toMatchObject({ code: "already_exists" });
    explicit.client.close();
  });

  test("pumps cross-host bytes through two independent host sessions", async () => {
    const source = await readyClient();
    const destination = await readyClient({}, destinationHostId);
    expect(source.client.hostId).toBe(hostId);
    expect(destination.client.hostId).toBe(destinationHostId);
    expect(source.ws.url).toContain(`host_id=${hostId}`);
    expect(destination.ws.url).toContain(`host_id=${destinationHostId}`);
    expect(source.offer.scope_id).toBe(hostId);
    expect(destination.offer.scope_id).toBe(destinationHostId);
    expect(source.offer.session_id).not.toBe(destination.offer.session_id);
    expect(source.pc.channel).not.toBe(destination.pc.channel);
    const sha256 = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
    const transferring = source.client.transferFileTo(
      destination.client,
      "/source/notes.txt",
      "/destination",
    );
    const readRequest = JSON.parse(source.pc.channel.sent.at(-1));
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: readRequest.request_id,
        ok: true,
        result: {
          stream_id: "source-stream",
          path: "/source/notes.txt",
          name: "notes.txt",
          length: 5,
          sha256,
        },
      }),
    );
    await Bun.sleep(1);
    const writeRequest = destination.pc.channel.sent
      .map((frame) => JSON.parse(frame))
      .find((frame) => frame.operation === "fs.write.begin");
    expect(writeRequest.payload).toMatchObject({
      dir: "/destination",
      name: "notes.txt",
      length: 5,
      sha256,
    });
    destination.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: writeRequest.request_id,
        ok: true,
        result: { stream_id: "destination-stream" },
      }),
    );
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "source-stream",
        sequence: 0,
        bytes_b64: btoa("hello"),
      }),
    );
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.end",
        stream_id: "source-stream",
        length: 5,
        sha256,
      }),
    );
    await Bun.sleep(2);
    const destinationFrames = destination.pc.channel.sent.map((frame) => JSON.parse(frame));
    expect(destinationFrames).toContainEqual(
      expect.objectContaining({
        type: "stream.chunk",
        stream_id: "destination-stream",
        bytes_b64: btoa("hello"),
      }),
    );
    expect(destinationFrames).toContainEqual(
      expect.objectContaining({ type: "stream.end", stream_id: "destination-stream" }),
    );
    destination.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.committed",
        stream_id: "destination-stream",
        path: "/destination/notes.txt",
      }),
    );
    await expect(transferring).resolves.toEqual({ path: "/destination/notes.txt" });
    source.client.close();
    destination.client.close();
  });

  test("rejects cross-host signaling and cannot settle a request on the other host channel", async () => {
    const source = await readyClient();
    const destination = await readyClient({}, destinationHostId);
    source.ws.receive({
      type: "rtc.status",
      session_id: source.offer.session_id,
      status: "failed",
      ...metadata,
      scope_id: destinationHostId,
    });
    expect(source.pc.channel.closed).toBe(false);

    const ping = source.client.ping();
    let settled = false;
    void ping.finally(() => {
      settled = true;
    });
    const request = JSON.parse(source.pc.channel.sent.at(-1));
    destination.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { pong: "wrong-host" },
      }),
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { pong: true },
      }),
    );
    await expect(ping).resolves.toEqual({ pong: true });
    source.client.close();
    destination.client.close();
  });

  test("destination stream errors stop both sides before more source bytes are forwarded", async () => {
    const { source, destination, transferring } = await startedTransfer();
    const failed = transferring.catch((error) => error);
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "source-stream",
        sequence: 0,
        bytes_b64: btoa("a"),
      }),
    );
    await Bun.sleep(1);
    const forwarded = framesOf(destination.pc.channel, "stream.chunk").length;
    destination.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.error",
        stream_id: "destination-stream",
        error: { code: "disk_full", detail: "destination rejected the write" },
      }),
    );
    expect((await failed).code).toBe("disk_full");
    expect(framesOf(source.pc.channel, "stream.cancel")).toHaveLength(1);
    expect(framesOf(destination.pc.channel, "stream.cancel")).toHaveLength(1);

    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "source-stream",
        sequence: 1,
        bytes_b64: btoa("b"),
      }),
    );
    await Bun.sleep(1);
    expect(framesOf(destination.pc.channel, "stream.chunk")).toHaveLength(forwarded);
    source.client.close();
    destination.client.close();
  });

  test("destination stream timeout cancels the stalled source and sends no further bytes", async () => {
    const { source, destination, transferring } = await startedTransfer({ streamTimeoutMs: 5 });
    const failed = transferring.catch((error) => error);
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.chunk",
        stream_id: "source-stream",
        sequence: 0,
        bytes_b64: btoa("a"),
      }),
    );
    await Bun.sleep(15);
    expect((await failed).code).toBe("stream_timeout");
    const forwarded = framesOf(destination.pc.channel, "stream.chunk").length;
    expect(framesOf(source.pc.channel, "stream.cancel")).toHaveLength(1);
    expect(framesOf(destination.pc.channel, "stream.cancel").length).toBeGreaterThanOrEqual(1);
    await Bun.sleep(5);
    expect(framesOf(destination.pc.channel, "stream.chunk")).toHaveLength(forwarded);
    source.client.close();
    destination.client.close();
  });

  test("source stream errors immediately abort the destination write", async () => {
    const { source, destination, transferring } = await startedTransfer();
    const failed = transferring.catch((error) => error);
    source.pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "stream.error",
        stream_id: "source-stream",
        error: { code: "read_failed", detail: "source read failed" },
      }),
    );
    expect((await failed).code).toBe("read_failed");
    expect(framesOf(destination.pc.channel, "stream.cancel")).toHaveLength(1);
    expect(framesOf(destination.pc.channel, "stream.chunk")).toHaveLength(0);
    source.client.close();
    destination.client.close();
  });

  test("source peer loss aborts the destination write", async () => {
    const { source, destination, transferring } = await startedTransfer();
    const failed = transferring.catch((error) => error);
    source.pc.channel.onclose?.();
    expect((await failed).code).toBe("connection_closed");
    expect(framesOf(destination.pc.channel, "stream.cancel")).toHaveLength(1);
    expect(framesOf(destination.pc.channel, "stream.chunk")).toHaveLength(0);
    source.client.close();
    destination.client.close();
  });

  test("destination peer loss cancels the source read before more bytes are consumed", async () => {
    const { source, destination, transferring } = await startedTransfer();
    const failed = transferring.catch((error) => error);
    destination.pc.channel.onclose?.();
    expect((await failed).code).toBe("connection_closed");
    expect(framesOf(source.pc.channel, "stream.cancel")).toHaveLength(1);
    expect(framesOf(destination.pc.channel, "stream.chunk")).toHaveLength(0);
    source.client.close();
    destination.client.close();
  });
});

describe("HostControlClient reconnect backoff", () => {
  // The client's own schedule: its default base delay and its cap.
  const schedule = { base: 500, cap: 30_000 };
  const v2 = { ...metadata, protocol_version: 2 };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** Let promise chains settle without letting any time pass. */
  async function settle(rounds = 20): Promise<void> {
    for (let round = 0; round < rounds; round += 1) await Promise.resolve();
  }

  /** The next frame of `type` the socket sends. Waits on the client's own
   *  work (signing an offer), never on the clock. */
  function nextSent(ws, type): Promise<Record<string, unknown>> {
    return new Promise((resolve) => {
      const send = ws.send.bind(ws);
      ws.send = (value: string) => {
        send(value);
        const frame = JSON.parse(value);
        if (frame.type !== type) return;
        ws.send = send;
        resolve(frame);
      };
    });
  }

  /** Run the fake clock to the next socket the client opens; how long it took. */
  function delayUntilNextSocket(): number {
    const before = FakeWebSocket.instances.length;
    const from = Date.now();
    for (let step = 0; step < 50 && FakeWebSocket.instances.length === before; step += 1) {
      jest.advanceTimersToNextTimer();
    }
    expect(FakeWebSocket.instances).toHaveLength(before + 1);
    return Date.now() - from;
  }

  /** A delay is the helper's for that failed attempt, inside its jitter bounds.
   *  The fake clock counts whole milliseconds, so allow one. */
  function expectScheduled(delay: number, attempt: number, random: number): void {
    const ceiling = Math.min(schedule.cap, schedule.base * 2 ** attempt);
    expect(delay).toBeGreaterThanOrEqual(Math.floor(ceiling * 0.7) - 1);
    expect(delay).toBeLessThanOrEqual(Math.ceil(ceiling * 1.3));
    expect(Math.abs(delay - backoffDelay(attempt, schedule, () => random))).toBeLessThanOrEqual(1);
  }

  /** The default schedule with no jitter: 500 ms, then doubling. */
  function plainDelay(attempt: number): number {
    return backoffDelay(attempt, schedule, () => 0.5);
  }

  function unsignedClient(): HostControlClient {
    return new HostControlClient(hostId, { reconnectRandom: () => 0.5 });
  }

  /** The server accepts the newest socket and greets it; the client offers. */
  async function acceptAndOffer() {
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [],
      ice_transport_policy: "all",
      ...metadata,
    });
    await settle();
    const pc = FakePeerConnection.instances.at(-1);
    return { ws, pc, offer: framesOf(ws, "rtc.offer").at(-1) };
  }

  /** `times` offers refused for want of a daemon, each retry on schedule. */
  async function refuseOffers(times: number): Promise<void> {
    for (let attempt = 0; attempt < times; attempt += 1) {
      const { ws, offer } = await acceptAndOffer();
      ws.receive({
        type: "rtc.status",
        session_id: offer.session_id,
        status: "unavailable",
        ...metadata,
      });
      expect(Math.abs(delayUntilNextSocket() - plainDelay(attempt))).toBeLessThanOrEqual(1);
    }
  }

  function hello(pc): void {
    pc.channel.onopen?.();
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "hello",
        protocol: HOST_CONTROL_PROTOCOL,
        capabilities: ["ping"],
      }),
    );
  }

  test("a host with no daemon: accepted, configured, offered, refused, and each retry waits longer up to the cap", async () => {
    // The production chain (#176): the server accepts the attach socket and
    // sends rtc.config; the client fetches the account's endorsements and
    // sends a signed offer; the server answers unavailable, as there is no
    // daemon; the client tries again. Before, every retry came half a second
    // later, for as long as the tab stayed open.
    const signed = await signedRtcTrust();
    const randoms = [0, 1, 0.5];
    let draws = 0;
    let endorsementFetches = 0;
    const client = new HostControlClient(hostId, {
      deviceConnection: true,
      reconnectRandom: () => randoms[draws++ % randoms.length],
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
      loadCarriedEndorsements: async () => {
        endorsementFetches += 1;
        return [];
      },
    });
    client.connect();
    const failures = 9;
    const delays: number[] = [];
    for (let attempt = 0; attempt < failures; attempt += 1) {
      const ws = FakeWebSocket.instances.at(-1);
      const offered = nextSent(ws, "rtc.offer");
      ws.onopen?.();
      ws.receive({
        type: "rtc.config",
        enabled: true,
        ice_servers: [{ urls: ["turn:relay.example"] }],
        ice_transport_policy: "relay",
        ...v2,
      });
      const offer = await offered;
      expect(offer).toHaveProperty("signed_envelope");
      ws.receive({
        type: "rtc.status",
        session_id: offer.session_id,
        status: "unavailable",
        ...v2,
      });
      const delay = delayUntilNextSocket();
      expectScheduled(delay, attempt, randoms[attempt % randoms.length]);
      delays.push(delay);
    }
    // 350, 1300, 2000, 2800, 10400, 16000, 21000, 39000, 30000 ms: under the
    // jitter, the ceiling doubles from 500 ms and holds at 30 s.
    const ceilings = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000];
    const observed = delays.map(
      (delay, attempt) => delay / (0.7 + randoms[attempt % randoms.length] * 0.6),
    );
    expect(observed.every((ceiling, attempt) => Math.abs(ceiling - ceilings[attempt]) <= 2)).toBe(
      true,
    );
    // Every accepted socket carried exactly one endorsement fetch and one offer.
    expect(endorsementFetches).toBe(failures);
    expect(
      FakeWebSocket.instances.slice(0, failures).map((ws) => framesOf(ws, "rtc.offer").length),
    ).toEqual(Array(failures).fill(1));
    client.close();
  });

  test("the daemon's hello restarts the schedule", async () => {
    const client = unsignedClient();
    client.connect();
    await refuseOffers(3);
    const { pc } = await acceptAndOffer();
    hello(pc);
    expect(client.getState()).toBe("ready");
    pc.channel.onclose?.();
    expect(Math.abs(delayUntilNextSocket() - plainDelay(0))).toBeLessThanOrEqual(1);
    client.close();
  });

  test("a resume the server confirms restarts the schedule", async () => {
    const client = unsignedClient();
    client.connect();
    await refuseOffers(2);
    // A peer that is up (the fake starts connected, its channel open) without
    // anything having reset the schedule: no hello, no connection event.
    const { ws, offer } = await acceptAndOffer();
    const binding = { binding_nonce: "f".repeat(32), binding_generation: 3 };
    ws.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status: "connected",
      ...binding,
      ...metadata,
    });
    ws.onclose?.({ code: 1012 });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(2))).toBeLessThanOrEqual(1);
    const resumedWs = FakeWebSocket.instances.at(-1);
    const resuming = nextSent(resumedWs, "rtc.resume");
    resumedWs.onopen?.();
    resumedWs.receive({ type: "rtc.config", enabled: true, ice_servers: [], ...metadata });
    const resume = await resuming;
    expect(resume).toMatchObject({ session_id: offer.session_id, ...binding });
    resumedWs.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status: "resumed",
      ...binding,
      ...metadata,
    });
    resumedWs.onclose?.({ code: 1012 });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(0))).toBeLessThanOrEqual(1);
    client.close();
  });

  test("a peer reaching connected restarts the schedule only once its daemon has said hello", async () => {
    const client = unsignedClient();
    client.connect();
    await refuseOffers(3);
    // Connected, and no hello: nothing shows the connection works.
    const { pc } = await acceptAndOffer();
    pc.connectionState = "connected";
    pc.onconnectionstatechange?.();
    pc.channel.onclose?.();
    expect(Math.abs(delayUntilNextSocket() - plainDelay(3))).toBeLessThanOrEqual(1);

    // A peer that said hello, then lost its socket twice (the peer kept),
    // and connects again after an ICE restart, which brings no new hello:
    // that peer works, and the schedule starts over.
    const second = await acceptAndOffer();
    hello(second.pc);
    for (let lost = 0; lost < 2; lost += 1) {
      FakeWebSocket.instances.at(-1).onclose?.({ code: 1006 });
      expect(Math.abs(delayUntilNextSocket() - plainDelay(lost))).toBeLessThanOrEqual(1);
    }
    second.pc.connectionState = "disconnected";
    second.pc.onconnectionstatechange?.();
    second.pc.connectionState = "connected";
    second.pc.onconnectionstatechange?.();
    FakeWebSocket.instances.at(-1).onclose?.({ code: 1006 });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(0))).toBeLessThanOrEqual(1);
    client.close();
  });

  test("a device's peer that connects and never says hello does not restart the schedule: the redials spread out to the cap", async () => {
    // Every peer now has a deadline (15 s). When connecting restarted the
    // schedule, such a host was redialled about every 15 s for ever.
    const signed = await signedRtcTrust();
    const client = new HostControlClient(hostId, {
      deviceConnection: true,
      reconnectRandom: () => 0.5,
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
    });
    client.connect();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const ws = FakeWebSocket.instances.at(-1);
      const offered = nextSent(ws, "rtc.offer");
      ws.onopen?.();
      ws.receive({
        type: "rtc.config",
        enabled: true,
        ice_servers: [],
        ice_transport_policy: "all",
        ...v2,
      });
      await offered;
      const pc = FakePeerConnection.instances.at(-1);
      pc.connectionState = "connected";
      pc.onconnectionstatechange?.();
      expect(client.getState()).not.toBe("ready");
      // Given up at its deadline; the next socket after the schedule's wait.
      waits.push(delayUntilNextSocket() - 15_000);
    }
    expect(waits.map((wait, attempt) => Math.abs(wait - plainDelay(attempt)) <= 1)).toEqual(
      Array(9).fill(true),
    );
    expect(Math.max(...waits)).toBeGreaterThanOrEqual(29_999);
    client.close();
  });

  test("pings and error frames do not restart the schedule", async () => {
    const client = unsignedClient();
    client.connect();
    await refuseOffers(2);
    const { ws, offer } = await acceptAndOffer();
    ws.receive({ type: "ping", ts: 1 });
    ws.receive({ type: "error", code: "invalid_frame" });
    ws.receive({ type: "ping", ts: 2 });
    ws.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status: "unavailable",
      ...metadata,
    });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(2))).toBeLessThanOrEqual(1);
    client.close();
  });

  test("Retry, a pin change and a wake still try at once, and the schedule carries on", async () => {
    const client = unsignedClient();
    client.connect();
    await refuseOffers(4);

    // Retry, and a pin change, both reach the client as retryConnection(). It
    // opens a socket without waiting out the 8 s the last failure earned.
    let { ws, offer } = await acceptAndOffer();
    ws.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status: "unavailable",
      ...metadata,
    });
    let sockets = FakeWebSocket.instances.length;
    client.retryConnection();
    expect(FakeWebSocket.instances).toHaveLength(sockets + 1);
    ({ ws, offer } = await acceptAndOffer());
    ws.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status: "unavailable",
      ...metadata,
    });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(5))).toBeLessThanOrEqual(1);

    // The page becoming visible, or the network returning, while a lost
    // socket waits for its turn: redialNow opens one at once.
    for (const wake of [
      () => document.dispatchEvent(new Event("visibilitychange")),
      () => window.dispatchEvent(new Event("online")),
    ]) {
      FakeWebSocket.instances.at(-1).onclose?.({ code: 1006 });
      sockets = FakeWebSocket.instances.length;
      wake();
      expect(FakeWebSocket.instances).toHaveLength(sockets + 1);
    }
    // The schedule is where the failures left it.
    FakeWebSocket.instances.at(-1).onclose?.({ code: 1006 });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(8))).toBeLessThanOrEqual(1);
    client.close();
  });

  test("Retry replaces a connection that reads as ready, at once", async () => {
    // The person is told the connection is not working while it may still
    // read as ready (a peer on which no channel opens): Retry must not wait
    // for it to fail first.
    const client = unsignedClient();
    client.connect();
    const { ws, pc } = await acceptAndOffer();
    hello(pc);
    expect(client.getState()).toBe("ready");
    const sockets = FakeWebSocket.instances.length;
    client.retryConnection();
    expect(FakeWebSocket.instances).toHaveLength(sockets + 1);
    expect(ws.closeCalls).toHaveLength(1);
    expect(pc.channel.closed).toBe(true);
    const fresh = await acceptAndOffer();
    expect(fresh.pc).not.toBe(pc);
    expect(fresh.offer.session_id).not.toBeUndefined();
    client.close();
  });

  /** The server answers the newest offer with `status`, and `code` if given. */
  function answer(ws, offer, status: string, code?: string): void {
    ws.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status,
      ...(code === undefined ? {} : { code }),
      ...metadata,
    });
  }

  /** A ready client whose socket was lost and redialled: its resume is out. */
  async function resuming() {
    const client = unsignedClient();
    client.connect();
    const { ws, pc, offer } = await acceptAndOffer();
    const binding = { binding_nonce: "e".repeat(32), binding_generation: 4 };
    ws.receive({
      type: "rtc.status",
      session_id: offer.session_id,
      status: "connected",
      ...binding,
      ...metadata,
    });
    hello(pc);
    ws.onclose?.({ code: 1012 });
    delayUntilNextSocket();
    const resumedWs = FakeWebSocket.instances.at(-1);
    const resume = nextSent(resumedWs, "rtc.resume");
    resumedWs.onopen?.();
    resumedWs.receive({ type: "rtc.config", enabled: true, ice_servers: [], ...metadata });
    await resume;
    return { client, ws: resumedWs, offer, peers: FakePeerConnection.instances.length };
  }

  test("a host with no room says so, retries on the backoff, and is never a refusal", async () => {
    const client = unsignedClient();
    client.connect();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const { ws, offer } = await acceptAndOffer();
      answer(ws, offer, attempt % 2 === 0 ? "failed" : "unavailable", "capacity");
      expect(client.getConnectionError()).toBe(HOST_FULL_MESSAGE);
      // Not what a host that has not approved this device says.
      expect(client.getOfferFailedAt()).toBe(0);
      expect(client.getSignedRtcRefusal()).toBeNull();
      expect(Math.abs(delayUntilNextSocket() - plainDelay(attempt))).toBeLessThanOrEqual(1);
    }
    // Still said while the next attempt is made, and gone when a peer says hello.
    const { pc } = await acceptAndOffer();
    expect(client.getConnectionError()).toBe(HOST_FULL_MESSAGE);
    hello(pc);
    expect(client.getState()).toBe("ready");
    expect(client.getConnectionError()).toBeNull();
    client.close();
  });

  test("a host with no room during a resume waits on the backoff, not a fresh offer at once", async () => {
    const { client, ws, offer, peers } = await resuming();
    answer(ws, offer, "unavailable", "capacity");
    await settle();
    expect(FakePeerConnection.instances).toHaveLength(peers);
    expect(framesOf(ws, "rtc.offer")).toHaveLength(0);
    expect(client.getConnectionError()).toBe(HOST_FULL_MESSAGE);
    expect(delayUntilNextSocket()).toBeGreaterThan(0);
    client.close();
  });

  test("no room is the host's word on its socket: a socket that closes or fails ends it until the host says it again", async () => {
    const client = unsignedClient();
    client.connect();
    for (const lose of [
      (ws) => ws.onclose?.({ code: 1006 }),
      (ws) => {
        ws.onerror?.();
        ws.onclose?.({ code: 1006 });
      },
    ]) {
      const { ws, offer } = await acceptAndOffer();
      answer(ws, offer, "failed", "capacity");
      expect(client.getConnectionError()).toBe(HOST_FULL_MESSAGE);
      // The redial on the backoff is deliberate: the host's word stands.
      delayUntilNextSocket();
      expect(client.getConnectionError()).toBe(HOST_FULL_MESSAGE);
      // The server goes away: a dropped link, not a full host.
      lose(FakeWebSocket.instances.at(-1));
      expect(client.getConnectionError()).toBeNull();
      delayUntilNextSocket();
    }
    // Said again, shown again.
    const { ws, offer } = await acceptAndOffer();
    answer(ws, offer, "unavailable", "capacity");
    expect(client.getConnectionError()).toBe(HOST_FULL_MESSAGE);
    client.close();
  });

  test("host_offline is the server's word that no daemon is connected: handled as unavailable", async () => {
    const client = unsignedClient();
    client.connect();
    for (const status of ["failed", "unavailable"]) {
      const { ws, offer } = await acceptAndOffer();
      answer(ws, offer, status, "host_offline");
      expect(client.getOfferFailedAt()).toBe(0);
      expect(client.getConnectionError()).toBeNull();
      delayUntilNextSocket();
    }
    client.close();
    // During a resume, as unavailable: a fresh offer at once on the same socket.
    const resumed = await resuming();
    answer(resumed.ws, resumed.offer, "unavailable", "host_offline");
    await settle();
    expect(framesOf(resumed.ws, "rtc.offer")).toHaveLength(1);
    resumed.client.close();
  });

  test("not_approved, any other code, an unknown one and none behave exactly as before", async () => {
    const client = unsignedClient();
    client.connect();
    const cases: Array<[string, string | undefined, boolean]> = [
      ["failed", undefined, true],
      ["failed", "not_approved", true],
      ["failed", "a_code_from_the_future", true],
      ["disabled", "capacity", true],
      ["unavailable", undefined, false],
      ["unavailable", "superseded", false],
      ["unavailable", "a_code_from_the_future", false],
    ];
    for (const [attempt, [status, code, refused]] of cases.entries()) {
      const { ws, offer } = await acceptAndOffer();
      const before = client.getOfferFailedAt();
      answer(ws, offer, status, code);
      if (refused) expect(client.getOfferFailedAt()).toBeGreaterThanOrEqual(Math.max(1, before));
      else expect(client.getOfferFailedAt()).toBe(before);
      expect(client.getConnectionError()).toBeNull();
      expect(Math.abs(delayUntilNextSocket() - plainDelay(attempt))).toBeLessThanOrEqual(1);
    }
    // And daemon_update_required still stops with its own message.
    const { ws, offer } = await acceptAndOffer();
    answer(ws, offer, "failed", "daemon_update_required");
    expect(client.getState()).toBe("error");
    expect(client.getConnectionError()).toBe(
      "Update SPAWN D on this host to share its connection.",
    );
    const sockets = FakeWebSocket.instances.length;
    jest.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(sockets);
    client.close();
  });

  test("the codes acted on are named in one list", () => {
    expect([...RTC_STATUS_CODES_ACTED_ON]).toEqual([
      "capacity",
      "host_offline",
      "daemon_update_required",
    ]);
    expect(HOST_FULL_MESSAGE).toBe(
      "This host has no room for another connection right now. SPAWN D keeps trying.",
    );
  });

  test("one 4010 reopens at once; a second in a row waits its turn", async () => {
    const client = unsignedClient();
    client.connect();
    FakeWebSocket.instances.at(-1).onopen?.();
    FakeWebSocket.instances.at(-1).onclose?.({ code: 4010 });
    expect(delayUntilNextSocket()).toBeLessThanOrEqual(1);

    FakeWebSocket.instances.at(-1).onopen?.();
    FakeWebSocket.instances.at(-1).onclose?.({ code: 4010 });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(0))).toBeLessThanOrEqual(1);
    FakeWebSocket.instances.at(-1).onclose?.({ code: 4010 });
    expect(Math.abs(delayUntilNextSocket() - plainDelay(1))).toBeLessThanOrEqual(1);

    // A working connection in between earns the next 4010 its quick reopen.
    const { ws, pc } = await acceptAndOffer();
    hello(pc);
    ws.onclose?.({ code: 4010 });
    expect(delayUntilNextSocket()).toBeLessThanOrEqual(1);
    client.close();
  });

  test("a refused handshake (error, then close) still backs off", () => {
    const client = unsignedClient();
    client.connect();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const ws = FakeWebSocket.instances.at(-1);
      ws.onerror?.();
      ws.onclose?.({ code: 1006 });
      expect(Math.abs(delayUntilNextSocket() - plainDelay(attempt))).toBeLessThanOrEqual(1);
    }
    client.close();
  });
});

describe("HostControlClient capabilities", () => {
  const FULL = [
    "ping",
    "fs.list",
    "fs.read",
    "fs.read.range",
    "fs.preview",
    "desktop.reveal",
    "desktop.open",
  ];

  test("a hello's capabilities are readable as soon as the client is ready", async () => {
    // Parsed before the ready transition, so no subscriber can see a ready
    // client that appears to support nothing and latch that conclusion.
    const seen: Array<ReadonlySet<string>> = [];
    const client = new HostControlClient(hostId, {});
    client.subscribe((state) => {
      if (state === "ready") seen.push(client.getCapabilities());
    });
    client.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...metadata,
    });
    await Promise.resolve();
    await Promise.resolve();
    const pc = FakePeerConnection.instances.at(-1);
    pc.channel.onopen?.();
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "hello",
        protocol: HOST_CONTROL_PROTOCOL,
        capabilities: FULL,
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].has("desktop.reveal")).toBe(true);
    expect(client.hasCapability("fs.read.range")).toBe(true);
    client.close();
  });

  test("a malformed capability entry is skipped without dropping the channel", async () => {
    // An odd entry from a future daemon means "we cannot read that item", not
    // "this connection is broken" and not "this host offers nothing".
    const { client, pc } = await readyClient({}, hostId, ["fs.list", 42]);
    expect(client.state).toBe("ready");
    expect([...client.getCapabilities()]).toEqual(["fs.list"]);
    expect(pc.channel.closed).toBe(false);
    client.close();
  });

  test("a hello without a capability list is simply no capabilities", async () => {
    const { client } = await readyClient({}, hostId, null);
    expect(client.state).toBe("ready");
    expect(client.getCapabilities().size).toBe(0);
    client.close();
  });

  test("capabilities are dropped on teardown", async () => {
    // A reconnect onto a downgraded daemon must not inherit the old menu.
    const { client } = await readyClient({}, hostId, FULL);
    expect(client.hasCapability("desktop.open")).toBe(true);
    client.close();
    expect(client.getCapabilities().size).toBe(0);
  });
});

describe("HostControlClient desktop actions", () => {
  const FULL = ["ping", "fs.read.range", "fs.preview", "desktop.reveal", "desktop.open"];

  test("reveal and open send a path and nothing else", async () => {
    // The wire has no field for an application, arguments or flags, so no
    // caller can steer what the host launches.
    const { client, pc } = await readyClient({}, hostId, FULL);
    client.reveal("~/Desktop/report.pdf").catch(() => {});
    client.openDefault("~/Desktop/report.pdf").catch(() => {});
    await Promise.resolve();
    const requests = framesOf(pc.channel, "request");
    const reveal = requests.find((frame) => frame.operation === "desktop.reveal");
    const open = requests.find((frame) => frame.operation === "desktop.open");
    expect(reveal.payload).toEqual({ path: "~/Desktop/report.pdf" });
    expect(open.payload).toEqual({ path: "~/Desktop/report.pdf" });
    expect(Object.keys(open.payload)).toEqual(["path"]);
    client.close();
  });

  test("stat rejects a malformed response rather than trusting it", async () => {
    const { client, pc } = await readyClient({}, hostId, FULL);
    const pending = client.stat("~/notes.txt");
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { path: 42, name: "notes.txt", kind: "file" },
      }),
    );
    await expect(pending).rejects.toThrow(/invalid file stat/i);
    client.close();
  });

  test("stat returns a well-formed result", async () => {
    const { client, pc } = await readyClient({}, hostId, FULL);
    const pending = client.stat("~/notes.txt");
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("fs.stat");
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { path: "/home/me/notes.txt", name: "notes.txt", kind: "file", size: 12 },
      }),
    );
    expect((await pending).size).toBe(12);
    client.close();
  });
});

describe("HostControlClient agent transcripts", () => {
  const WITH_TRANSCRIPTS = ["ping", "fs.read", "agent.transcripts"];

  test("asks by harness, conversation id and folder, and returns the report", async () => {
    const { client, pc } = await readyClient({}, hostId, WITH_TRANSCRIPTS);
    const pending = client.agentTranscripts({
      agentKind: "claude-code",
      conversationId: "45171e5a-5951-4d38-81e5-e1c0f9639d80",
      cwd: "/home/me/proj",
    });
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("agent.transcripts");
    expect(request.payload).toEqual({
      agent_kind: "claude-code",
      conversation_id: "45171e5a-5951-4d38-81e5-e1c0f9639d80",
      cwd: "/home/me/proj",
    });
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: {
          agent_kind: "claude-code",
          supported: true,
          transcripts: [
            {
              path: "/home/me/.claude/projects/-home-me-proj/45171e5a-5951-4d38-81e5-e1c0f9639d80.jsonl",
              name: "45171e5a-5951-4d38-81e5-e1c0f9639d80.jsonl",
              size: 4096,
              modified_at: 1_700_000_000,
              role: "conversation",
              conversation_id: "45171e5a-5951-4d38-81e5-e1c0f9639d80",
            },
          ],
          searched: ["/home/me/.claude/projects"],
          truncated: false,
        },
      }),
    );
    const report = await pending;
    expect(report.transcripts).toHaveLength(1);
    expect(report.transcripts[0].role).toBe("conversation");
    client.close();
  });

  test("an id that is not a UUID is never asked about, and never named back", async () => {
    const { client, pc } = await readyClient({}, hostId, WITH_TRANSCRIPTS);
    const pending = client.agentTranscripts({
      agentKind: "claude-code",
      conversationId: "--dangerously-skip-permissions",
      cwd: "/w",
    });
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.payload).toEqual({ agent_kind: "claude-code", cwd: "/w" });
    const file = {
      path: "/home/me/.claude/projects/-w/x.jsonl",
      name: "x.jsonl",
      size: 1,
      role: "conversation",
    };
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: {
          agent_kind: "claude-code",
          supported: true,
          transcripts: [
            { ...file, conversation_id: "-p" },
            { ...file, conversation_id: "45171E5A-5951-4D38-81E5-E1C0F9639D80" },
            file,
          ],
          searched: [],
          truncated: false,
        },
      }),
    );
    const report = await pending;
    expect(report.transcripts.map((entry) => entry.conversation_id)).toEqual([
      null,
      "45171e5a-5951-4d38-81e5-e1c0f9639d80",
      null,
    ]);
    client.close();
  });

  test("a window without a recorded id asks by folder only", async () => {
    const { client, pc } = await readyClient({}, hostId, WITH_TRANSCRIPTS);
    void client
      .agentTranscripts({ agentKind: "codex", conversationId: null, cwd: "/w" })
      .catch(() => undefined);
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.payload).toEqual({ agent_kind: "codex", cwd: "/w" });
    client.close();
  });

  test("a malformed report is refused rather than rendered", async () => {
    const { client, pc } = await readyClient({}, hostId, WITH_TRANSCRIPTS);
    const pending = client.agentTranscripts({ agentKind: "claude-code" });
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: {
          agent_kind: "claude-code",
          supported: true,
          transcripts: [{ path: "/x", name: "x", size: 1, role: "whatever" }],
          searched: [],
          truncated: false,
        },
      }),
    );
    await expect(pending).rejects.toThrow(/invalid transcript report/i);
    client.close();
  });
});

describe("HostControlClient ranged reads", () => {
  const FULL = ["ping", "fs.read", "fs.read.range", "fs.preview"];

  test("rejects nonsensical ranges before they reach the wire", async () => {
    const { client, pc } = await readyClient({}, hostId, FULL);
    const before = framesOf(pc.channel, "request").length;
    await expect(client.readRange("~/a", -1, 10)).rejects.toThrow(/non-negative/i);
    await expect(client.readRange("~/a", 0, 0)).rejects.toThrow(/between 1 and 16 MiB/i);
    await expect(client.readRange("~/a", 0, 64 * 1024 * 1024)).rejects.toThrow(
      /between 1 and 16 MiB/i,
    );
    expect(framesOf(pc.channel, "request")).toHaveLength(before);
    client.close();
  });

  test("sends offset and length as its own operation", async () => {
    // Never as extra keys on fs.read: an older daemon ignores unknown keys and
    // would whole-file hash a 512 MiB video to answer a 4 KiB question.
    const { client, pc } = await readyClient({}, hostId, FULL);
    client.readRange("~/video.mp4", 0, 4096).catch(() => {});
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("fs.read.range");
    expect(request.payload).toEqual({ path: "~/video.mp4", offset: 0, length: 4096 });
    client.close();
  });

  test("refuses a host that returns more bytes than were asked for", async () => {
    const { client, pc } = await readyClient({}, hostId, FULL);
    const pending = client.readRange("~/video.mp4", 0, 16);
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: {
          stream_id: "range-1",
          path: "/home/me/video.mp4",
          name: "video.mp4",
          offset: 0,
          length: 999,
          file_size: 999,
          sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
        },
      }),
    );
    await expect(pending).rejects.toThrow(/more bytes than requested/i);
    client.close();
  });

  test("previewImage only accepts allowlisted render sizes", async () => {
    // A free integer would let a caller ask a third-party QuickLook generator
    // for a 16384px render and allocate a gigabyte on someone's laptop.
    const { client, pc } = await readyClient({}, hostId, FULL);
    const before = framesOf(pc.channel, "request").length;
    await expect(client.previewImage("~/deck.key", 16384)).rejects.toThrow(/unsupported/i);
    await expect(client.previewImage("~/deck.key", 300)).rejects.toThrow(/unsupported/i);
    expect(framesOf(pc.channel, "request")).toHaveLength(before);

    client.previewImage("~/deck.key", 256).catch(() => {});
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("fs.preview");
    expect(request.payload).toEqual({ path: "~/deck.key", max_pixels: 256 });
    client.close();
  });
});

describe("HostControlClient readHead", () => {
  test("reads a small file whole rather than cancelling a stream", async () => {
    // Cancelling leaves a tombstone, and enough live tombstones tear the
    // control channel down. A file already under the limit needs no range.
    const { client, pc } = await readyClient({}, hostId, ["fs.read", "fs.read.range"]);
    client.readHead("~/notes.txt", 96 * 1024, { size: 12 }).catch(() => {});
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("fs.read");
    expect(framesOf(pc.channel, "request").some((f) => f.operation === "fs.read.range")).toBe(
      false,
    );
    client.close();
  });

  test("uses a real ranged read for a large file", async () => {
    const { client, pc } = await readyClient({}, hostId, ["fs.read", "fs.read.range"]);
    client.readHead("~/huge.log", 4096, { size: 50_000_000 }).catch(() => {});
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("fs.read.range");
    expect(request.payload.length).toBe(4096);
    client.close();
  });

  test("declines rather than cancelling when the host has no ranged read", async () => {
    const { client, pc } = await readyClient({}, hostId, ["fs.read"]);
    const before = framesOf(pc.channel, "request").length;
    await expect(client.readHead("~/huge.log", 4096, { size: 50_000_000 })).rejects.toThrow(
      /cannot read part of a file/i,
    );
    // Nothing was started, so nothing needs cancelling.
    expect(framesOf(pc.channel, "request")).toHaveLength(before);
    client.close();
  });
});

/** A consumer channel as the shared connection hands it out: opens later. */
class FakeConsumerChannel {
  readyState = "connecting";
  sent: string[] = [];
  closed = false;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;

  constructor(readonly label: string) {}

  send(value: string) {
    if (this.readyState !== "open") throw new Error("Channel is not open");
    this.sent.push(value);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = "closed";
    this.onclose?.();
  }

  open() {
    this.readyState = "open";
    this.onopen?.();
  }

  hello(capabilities = ["ping", "host.metrics", "fs.read"]) {
    this.receive({ version: 1, type: "hello", protocol: HOST_CONTROL_PROTOCOL, capabilities });
  }

  /** What a daemon at its consumer limit does: accept the stream, then close it. */
  refuse() {
    this.open();
    this.readyState = "closed";
    this.closed = true;
    this.onclose?.();
  }

  receive(frame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }

  requests() {
    return this.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === "request");
  }

  answerLast(result: unknown = { pong: true }) {
    const request = this.requests().at(-1);
    this.receive({
      version: 1,
      type: "response",
      request_id: request.request_id,
      ok: true,
      result,
    });
  }
}

class FakeSharedConnection {
  snapshot = {
    state: "ready",
    generation: "peer-1",
    capabilities: [],
    refusal: null,
    trust: "verified",
  };
  channels: FakeConsumerChannel[] = [];
  listeners = new Set<() => void>();

  getSnapshot() {
    return this.snapshot;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  createChannel(label: string) {
    const channel = new FakeConsumerChannel(label);
    this.channels.push(channel);
    return channel;
  }

  retry() {}

  publish(snapshot) {
    this.snapshot = { ...this.snapshot, ...snapshot };
    for (const listener of this.listeners) listener();
  }

  latest() {
    return this.channels.at(-1);
  }
}

async function readyConsumer(options = {}) {
  const connection = new FakeSharedConnection();
  const client = new HostControlClient(hostId, {
    sharedConnection: connection,
    reconnectBaseDelayMs: 1,
    reconnectRandom: () => 0,
    ...options,
  });
  const states: string[] = [];
  client.subscribe((state) => states.push(state));
  client.connect();
  connection.latest().open();
  connection.latest().hello();
  expect(client.getState()).toBe("ready");
  return { client, connection, states };
}

/** Send and answer `count` pings, one at a time, as a live view does; a
 *  replacement channel that is still opening is admitted first. */
async function pingRepeatedly(client, connection, count: number) {
  for (let index = 0; index < count; index += 1) {
    const channel = connection.latest();
    if (channel.readyState === "connecting") {
      channel.open();
      channel.hello();
    }
    const ping = client.ping();
    channel.answerLast();
    await ping;
  }
}

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("HostControlClient consumer channel rotation", () => {
  // Every test here walks a channel to its budget, answering about 4,000
  // requests one at a time: 1–3 s alone, but several times that on a loaded
  // machine (one full run took 7 s while mobile's jest ran alongside), past
  // bun's 5 s default. Each has 30 s, a limit for a hung test, not a slow one.
  test("a long-lived consumer swaps channels before the daemon's 4,096-id limit, unnoticed", async () => {
    const { client, connection, states } = await readyConsumer();
    await pingRepeatedly(client, connection, CHANNEL_ROTATE_AFTER_REQUESTS);
    // Idle past the mark: the swap happens now, not at the next caller's cost.
    await Promise.resolve();
    expect(connection.channels).toHaveLength(2);
    const [spent, fresh] = connection.channels;
    expect(spent.closed).toBe(true);
    expect(spent.requests()).toHaveLength(CHANNEL_ROTATE_AFTER_REQUESTS);
    expect(fresh.label).toMatch(/^spawn\.host\.ctl\/[0-9a-f-]{36}$/);
    expect(fresh.label).not.toBe(spent.label);

    // A request made while the replacement opens waits for it; nothing is
    // sent on the spent channel, and nothing fails.
    const waiting = client.request("host.metrics", {});
    expect(fresh.sent).toHaveLength(0);
    fresh.open();
    expect(fresh.sent).toHaveLength(0);
    fresh.hello();
    expect(fresh.requests().map((frame) => frame.operation)).toEqual(["host.metrics"]);
    fresh.answerLast({ sample: { cpu_percent: 1 } });
    await expect(waiting).resolves.toEqual({ sample: { cpu_percent: 1 } });

    // Well past what one channel may carry, and the view never left ready.
    await pingRepeatedly(client, connection, 2 * CHANNEL_ROTATE_AFTER_REQUESTS);
    expect(connection.channels).toHaveLength(4);
    for (const channel of connection.channels)
      expect(channel.requests().length).toBeLessThanOrEqual(CHANNEL_REQUEST_BUDGET);
    expect(states).toEqual(["idle", "connecting", "ready"]);
    expect(client.hasCapability("host.metrics")).toBe(true);
    client.close();
  }, 30_000);

  test("the swap waits for in-flight work, and past the budget requests wait for the swap", async () => {
    const { client, connection } = await readyConsumer();
    await pingRepeatedly(client, connection, CHANNEL_ROTATE_AFTER_REQUESTS - 1);
    const first = connection.latest();

    // A read that stays open across the mark: its frames belong to this channel.
    const reading = client.readFile("/private/slow.log");
    first.answerLast({
      stream_id: "slow-read",
      path: "/private/slow.log",
      name: "slow.log",
      length: 0,
      sha256: EMPTY_SHA256,
    });
    const read = await reading;
    await Promise.resolve();
    expect(connection.channels).toHaveLength(1);

    // Still under the budget: requests keep using the busy channel.
    await pingRepeatedly(
      client,
      connection,
      CHANNEL_REQUEST_BUDGET - CHANNEL_ROTATE_AFTER_REQUESTS,
    );
    expect(first.requests()).toHaveLength(CHANNEL_REQUEST_BUDGET);
    expect(connection.channels).toHaveLength(1);

    // At the budget: the next request is held, not sent.
    const held = client.request("host.metrics", {}, { timeoutMs: 5_000 });
    expect(first.requests()).toHaveLength(CHANNEL_REQUEST_BUDGET);
    expect(connection.channels).toHaveLength(1);

    // The read finishes; only now is the channel idle and swapped.
    first.receive({
      version: 1,
      type: "stream.end",
      stream_id: "slow-read",
      length: 0,
      sha256: EMPTY_SHA256,
    });
    await expect(collectAll(read.stream)).resolves.toHaveLength(0);
    await Promise.resolve();
    expect(first.closed).toBe(true);
    const second = connection.latest();
    expect(second).not.toBe(first);
    second.open();
    second.hello();
    expect(second.requests().map((frame) => frame.operation)).toEqual(["host.metrics"]);
    second.answerLast({ ok: 1 });
    await expect(held).resolves.toEqual({ ok: 1 });
    expect(client.getState()).toBe("ready");
    client.close();
  }, 30_000);

  /** A channel at its budget with a read still open across the mark. */
  async function consumerAtBudget(options = {}) {
    const { client, connection } = await readyConsumer(options);
    await pingRepeatedly(client, connection, CHANNEL_ROTATE_AFTER_REQUESTS - 1);
    const first = connection.latest();
    const reading = client.readFile("/private/slow.log");
    first.answerLast({
      stream_id: "slow-read",
      path: "/private/slow.log",
      name: "slow.log",
      length: 0,
      sha256: EMPTY_SHA256,
    });
    const read = await reading;
    await pingRepeatedly(
      client,
      connection,
      CHANNEL_REQUEST_BUDGET - CHANNEL_ROTATE_AFTER_REQUESTS,
    );
    expect(first.requests()).toHaveLength(CHANNEL_REQUEST_BUDGET);
    const finishRead = async () => {
      first.receive({
        version: 1,
        type: "stream.end",
        stream_id: "slow-read",
        length: 0,
        sha256: EMPTY_SHA256,
      });
      await expect(collectAll(read.stream)).resolves.toHaveLength(0);
      for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
    };
    return { client, connection, first, finishRead };
  }

  test("a stream opened at the budget waits for the swap instead of blocking it", async () => {
    const { client, connection, first, finishRead } = await consumerAtBudget();
    // Held, not sent: it has no claim on the spent channel.
    const next = client.readFile("/private/next.log", { timeoutMs: 5_000 });
    expect(first.requests()).toHaveLength(CHANNEL_REQUEST_BUDGET);

    // The read on the spent channel ends: nothing is in flight there, so the
    // swap starts now rather than when the held open times out.
    await finishRead();
    expect(first.closed).toBe(true);
    expect(connection.channels).toHaveLength(2);
    const second = connection.latest();
    second.open();
    second.hello();
    expect(second.requests().map((frame) => frame.operation)).toEqual(["fs.read"]);
    second.answerLast({
      stream_id: "next-read",
      path: "/private/next.log",
      name: "next.log",
      length: 0,
      sha256: EMPTY_SHA256,
    });
    const opened = await next;
    expect(opened.streamId).toBe("next-read");

    // Once on the replacement, the open stream holds that channel as before.
    second.receive({
      version: 1,
      type: "stream.end",
      stream_id: "next-read",
      length: 0,
      sha256: EMPTY_SHA256,
    });
    await expect(collectAll(opened.stream)).resolves.toHaveLength(0);
    expect(client.getState()).toBe("ready");
    expect(connection.channels).toHaveLength(2);
    client.close();
  }, 30_000);

  test("a write begun at the budget waits for the swap instead of blocking it", async () => {
    const { client, connection, first, finishRead } = await consumerAtBudget({
      streamTimeoutMs: 5_000,
    });
    const writing = client.writeStream(new Blob([]).stream(), {
      dir: "/private",
      name: "empty.txt",
      length: 0,
      sha256: EMPTY_SHA256,
    });
    expect(first.requests()).toHaveLength(CHANNEL_REQUEST_BUDGET);

    await finishRead();
    expect(first.closed).toBe(true);
    const second = connection.latest();
    expect(second).not.toBe(first);
    second.open();
    second.hello();
    expect(second.requests().map((frame) => frame.operation)).toEqual(["fs.write.begin"]);
    second.answerLast({ stream_id: "empty-write" });
    await waitFor(() => second.sent.some((frame) => JSON.parse(frame).type === "stream.end"));
    second.receive({
      version: 1,
      type: "stream.committed",
      stream_id: "empty-write",
      path: "/private/empty.txt",
    });
    await expect(writing).resolves.toBe("/private/empty.txt");
    expect(client.getState()).toBe("ready");
    client.close();
  }, 30_000);

  test("a held stream open that gives up leaves the channel free to swap", async () => {
    const { client, connection, first, finishRead } = await consumerAtBudget();
    const abandoned = client.readFile("/private/next.log", { timeoutMs: 1 });
    await expect(abandoned).rejects.toThrow("timed out");
    await finishRead();
    expect(first.closed).toBe(true);
    const second = connection.latest();
    second.open();
    second.hello();
    // It was never sent, so nothing reaches either channel for it.
    expect(second.sent).toHaveLength(0);
    for (const channel of connection.channels)
      expect(channel.sent.map((frame) => JSON.parse(frame).type)).not.toContain("cancel");
    await pingRepeatedly(client, connection, 1);
    expect(connection.channels).toHaveLength(2);
    client.close();
  }, 30_000);

  test("a held request that times out was never sent, so nothing is cancelled", async () => {
    const { client, connection } = await readyConsumer();
    await pingRepeatedly(client, connection, CHANNEL_ROTATE_AFTER_REQUESTS);
    await Promise.resolve();
    const fresh = connection.latest();
    const held = client.request("host.metrics", {}, { timeoutMs: 1 });
    await expect(held).rejects.toThrow("timed out");
    fresh.open();
    fresh.hello();
    expect(fresh.sent).toHaveLength(0);
    for (const channel of connection.channels)
      expect(channel.sent.map((frame) => JSON.parse(frame).type)).not.toContain("cancel");
    client.close();
  }, 30_000);

  test("a replacement that never says hello is retired instead of holding requests for ever", async () => {
    const { client, connection } = await readyConsumer({ connectTimeoutMs: 5 });
    await pingRepeatedly(client, connection, CHANNEL_ROTATE_AFTER_REQUESTS);
    await Promise.resolve();
    const stuck = connection.latest();
    const held = client.request("host.metrics", {}, { timeoutMs: 5_000 });
    await expect(held).rejects.toThrow();
    expect(stuck.closed).toBe(true);
    await waitFor(() => connection.channels.length === 3);
    connection.latest().open();
    connection.latest().hello();
    expect(client.getState()).toBe("ready");
    client.close();
  }, 30_000);
});

describe("HostControlClient refused consumer channel", () => {
  test("a daemon at its consumer limit gets a clear error and a slow retry, not a loop", async () => {
    const connection = new FakeSharedConnection();
    const client = new HostControlClient(hostId, {
      sharedConnection: connection,
      reconnectBaseDelayMs: 5,
      reconnectRandom: () => 0,
    });
    client.connect();
    // One refusal can be a race with a channel that is still closing.
    connection.latest().refuse();
    expect(client.getState()).toBe("connecting");
    expect(client.getConnectionError()).toBeNull();
    await waitFor(() => connection.channels.length === 2);
    connection.latest().refuse();
    expect(client.getState()).toBe("error");
    expect(client.getConnectionError()).toBe(CONSUMER_REFUSED_MESSAGE);
    expect(client.getConnectionError()).toContain("SPAWN D");

    // A snapshot change does not reopen behind the backoff (4 × 5 ms × 0.7).
    connection.publish({ info: { kind: "direct", rttMs: 3, protocol: "udp" } });
    expect(connection.channels).toHaveLength(2);
    await waitFor(() => connection.channels.length === 3);
    // Still refused: still saying why, and backing off further.
    expect(client.getState()).toBe("error");
    connection.latest().refuse();
    expect(client.getState()).toBe("error");
    await Bun.sleep(10);
    expect(connection.channels).toHaveLength(3);
    await waitFor(() => connection.channels.length === 4);

    // A view closes elsewhere; the next attempt is admitted.
    connection.latest().open();
    connection.latest().hello();
    expect(client.getState()).toBe("ready");
    expect(client.getConnectionError()).toBeNull();
    client.close();
  });

  test("a channel lost after its hello is an ordinary reconnect, never a refusal", async () => {
    const { client, connection } = await readyConsumer();
    for (let round = 0; round < 3; round += 1) {
      connection.latest().close();
      await waitFor(() => connection.channels.length === round + 2);
      expect(client.getConnectionError()).toBeNull();
      connection.latest().open();
      connection.latest().hello();
      expect(client.getState()).toBe("ready");
    }
    client.close();
  });

  /** A consumer refused twice in a row, saying so, with its slow retry due. */
  async function refusedConsumer(options = {}) {
    const connection = new FakeSharedConnection();
    const client = new HostControlClient(hostId, {
      sharedConnection: connection,
      reconnectBaseDelayMs: 5,
      reconnectRandom: () => 0,
      ...options,
    });
    client.connect();
    connection.latest().refuse();
    await waitFor(() => connection.channels.length === 2);
    connection.latest().refuse();
    expect(client.getConnectionError()).toBe(CONSUMER_REFUSED_MESSAGE);
    return { client, connection };
  }

  test("an attempt that fails for another reason stops blaming the view limit", async () => {
    const { client, connection } = await refusedConsumer({ connectTimeoutMs: 30 });
    // The slow retry opens a channel that the owner tab never opens: its hello
    // deadline ends it, which is not a refusal.
    await waitFor(() => connection.channels.length === 3);
    const unopened = connection.latest();
    await waitFor(() => unopened.closed, 1_000);
    expect(unopened.closed).toBe(true);
    expect(client.getConnectionError()).toBeNull();
    expect(client.getState()).toBe("connecting");

    // Refusals count only in a row: the next one is retried quietly again.
    await waitFor(() => connection.channels.length === 4);
    connection.latest().refuse();
    expect(client.getConnectionError()).toBeNull();
    expect(client.getState()).toBe("connecting");
    await waitFor(() => connection.channels.length === 5);
    connection.latest().open();
    connection.latest().hello();
    expect(client.getState()).toBe("ready");
    client.close();
  });

  test("a channel that cannot be created is not reported as the view limit", async () => {
    const { client, connection } = await refusedConsumer();
    const createChannel = connection.createChannel.bind(connection);
    let failures = 1;
    connection.createChannel = (label: string) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("Too many data channels");
      }
      return createChannel(label);
    };
    await waitFor(() => failures === 0);
    expect(failures).toBe(0);
    expect(client.getConnectionError()).toBeNull();
    await waitFor(() => connection.channels.length === 3);
    expect(client.getState()).toBe("connecting");
    client.close();
  });

  test("losing the shared connection clears a refusal: a new peer is a new budget", async () => {
    const connection = new FakeSharedConnection();
    const client = new HostControlClient(hostId, {
      sharedConnection: connection,
      reconnectBaseDelayMs: 1_000,
      reconnectRandom: () => 0,
    });
    client.connect();
    connection.latest().refuse();
    connection.publish({ state: "connecting", generation: null });
    connection.publish({ state: "ready", generation: "peer-2" });
    expect(connection.channels).toHaveLength(2);
    // Without the reset this would be the second refusal in a row.
    connection.latest().refuse();
    expect(client.getState()).toBe("connecting");
    expect(client.getConnectionError()).toBeNull();
    client.close();
  });
});

describe("HostControlClient tool channel retries wait their turn", () => {
  // The default waits, here with no jitter: a lost or failed channel's from
  // half a second, doubling to 30 s; one refused twice, from 2 s as before.
  const wait = (failures: number) => Math.min(30_000, 500 * 2 ** failures);
  const refusedWait = (beyondTwo: number) => Math.min(30_000, 2_000 * 2 ** beyondTwo);

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function toolOn(connection: FakeSharedConnection) {
    const client = new HostControlClient(hostId, {
      sharedConnection: connection,
      reconnectRandom: () => 0.5,
    });
    client.connect();
    return client;
  }

  /** What the shared connection does every couple of seconds while it is
   *  ready: publish a snapshot whose round trip has changed. */
  function notify(connection: FakeSharedConnection, times: number) {
    for (let n = 0; n < times; n += 1)
      connection.publish({ info: { kind: "direct", rttMs: n, protocol: "udp" } });
  }

  test("after a lost tool channel, twenty notifications before the wait is over open nothing; the wait does", () => {
    const connection = new FakeSharedConnection();
    const client = toolOn(connection);
    connection.latest().open();
    connection.latest().hello();
    expect(client.getState()).toBe("ready");
    const waited: number[] = [];
    for (let failures = 0; failures < 8; failures += 1) {
      // Lost: closed by the daemon or the owner tab, or never opened at all.
      connection.latest().close();
      const before = connection.channels.length;
      notify(connection, 20);
      jest.advanceTimersByTime(wait(failures) - 1);
      notify(connection, 20);
      expect(connection.channels).toHaveLength(before);
      jest.advanceTimersByTime(1);
      expect(connection.channels).toHaveLength(before + 1);
      waited.push(wait(failures));
    }
    expect(waited).toEqual([500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
    // A hello: the wait starts again from the beginning.
    connection.latest().open();
    connection.latest().hello();
    expect(client.getState()).toBe("ready");
    connection.latest().close();
    const before = connection.channels.length;
    jest.advanceTimersByTime(wait(0));
    expect(connection.channels).toHaveLength(before + 1);
    client.close();
  });

  test("a refused tool channel and one that cannot be created wait their turn too", () => {
    const connection = new FakeSharedConnection();
    const client = toolOn(connection);
    // Refused once: not yet the view limit, retried as a lost one is.
    connection.latest().refuse();
    notify(connection, 20);
    expect(connection.channels).toHaveLength(1);
    jest.advanceTimersByTime(wait(0));
    expect(connection.channels).toHaveLength(2);
    // Refused twice: the view limit, said, and retried from 2 s as before.
    connection.latest().refuse();
    expect(client.getConnectionError()).toBe(CONSUMER_REFUSED_MESSAGE);
    notify(connection, 20);
    jest.advanceTimersByTime(refusedWait(0) - 1);
    notify(connection, 20);
    expect(connection.channels).toHaveLength(2);
    jest.advanceTimersByTime(1);
    expect(connection.channels).toHaveLength(3);
    // Lost before it opened, then the owner tab cannot create the next one.
    const createChannel = connection.createChannel.bind(connection);
    let refusals = 1;
    connection.createChannel = (label: string) => {
      if (refusals-- > 0) throw new Error("Daemon is not connected");
      return createChannel(label);
    };
    connection.latest().close();
    jest.advanceTimersByTime(wait(1));
    expect(refusals).toBe(0);
    expect(connection.channels).toHaveLength(3);
    notify(connection, 20);
    expect(connection.channels).toHaveLength(3);
    jest.advanceTimersByTime(wait(2));
    expect(connection.channels).toHaveLength(4);
    client.close();
  });

  test("a connection this tool has made no attempt on opens one at once, and the wait starts again", () => {
    const connection = new FakeSharedConnection();
    const client = toolOn(connection);
    expect(connection.channels).toHaveLength(1);
    connection.latest().close();
    jest.advanceTimersByTime(wait(0));
    connection.latest().close();
    expect(connection.channels).toHaveLength(2);
    // Mid-wait, the connection leaves ready and comes back on a new peer.
    connection.publish({ state: "connecting", generation: null });
    connection.publish({ state: "ready", generation: "peer-2" });
    expect(connection.channels).toHaveLength(3);
    // Lost on it: the first wait again, not the third.
    connection.latest().close();
    notify(connection, 20);
    jest.advanceTimersByTime(wait(0) - 1);
    expect(connection.channels).toHaveLength(3);
    jest.advanceTimersByTime(1);
    expect(connection.channels).toHaveLength(4);
    // A new peer announced while ready, with no gap in between, is new too.
    connection.latest().close();
    connection.publish({ generation: "peer-3" });
    expect(connection.channels).toHaveLength(5);
    // And one that left ready and came back the same (ICE recovery) is
    // treated as new as well, as a terminal treats it.
    connection.latest().close();
    connection.publish({ state: "connecting" });
    connection.publish({ state: "ready" });
    expect(connection.channels).toHaveLength(6);
    client.close();
  });
});

async function collectAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    chunks.push(value);
  }
}

describe("HostControlClient conversation inspection", () => {
  const WITH_CONV = ["ping", "conv.v1"];
  const sessionId = "33333333-3333-4333-8333-333333333333";

  test("asks about one window and returns what its host says", async () => {
    const { client, pc } = await readyClient({}, hostId, WITH_CONV);
    expect(client.hasCapability("conv.v1")).toBe(true);
    const pending = client.inspectConversation(sessionId);
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    expect(request.operation).toBe("conv.inspect");
    expect(request.payload).toEqual({ session_id: sessionId });
    const result = {
      agent: "claude-code",
      conversation_id: "4e0b4642-0972-40ac-9a18-61d542276b76",
      state: "idle",
      cli_version: "2.1.288",
      live_elsewhere: true,
      fresh: false,
      shared_server: false,
      source: "parked",
    };
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result,
      }),
    );
    expect(await pending).toEqual(result);
    client.close();
  });

  test("asks whether the window's Codex takes --no-daemon, and reads only the answer", async () => {
    for (const [result, expected] of [
      [{ codex_no_daemon: true }, true],
      [{ codex_no_daemon: false }, false],
      [{ codex_no_daemon: null }, null],
    ] as const) {
      const { client, pc } = await readyClient({}, hostId, WITH_CONV);
      const pending = client.codexNoDaemon(sessionId);
      await Promise.resolve();
      const request = framesOf(pc.channel, "request").at(-1);
      expect(request.operation).toBe("conv.launch");
      expect(request.payload).toEqual({ session_id: sessionId });
      pc.channel.receive(
        JSON.stringify({
          version: 1,
          type: "response",
          request_id: request.request_id,
          ok: true,
          result,
        }),
      );
      expect(await pending).toBe(expected);
      client.close();
    }
    const { client, pc } = await readyClient({}, hostId, WITH_CONV);
    const pending = client.codexNoDaemon(sessionId);
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { codex_no_daemon: "yes" },
      }),
    );
    await expect(pending).rejects.toThrow("invalid launch report");
    client.close();
  });

  test("a malformed answer is refused rather than believed", async () => {
    const { client, pc } = await readyClient({}, hostId, WITH_CONV);
    const pending = client.inspectConversation(sessionId);
    await Promise.resolve();
    const request = framesOf(pc.channel, "request").at(-1);
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "response",
        request_id: request.request_id,
        ok: true,
        result: { agent: "claude-code", conversation_id: "../../x", live_elsewhere: false },
      }),
    );
    await expect(pending).rejects.toThrow(/invalid conversation report/i);
    client.close();
  });
});

describe("HostControlClient gives up before an offer and says why (#182)", () => {
  const v2 = { ...metadata, protocol_version: 2 };
  const accountId = "00000000-0000-4000-8000-0000000000aa";
  // The app's QueryClient defaults (lib/query.tsx).
  const appQueryDefaults = {
    queries: { staleTime: 10_000, refetchOnWindowFocus: false, retry: 1 },
  };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** Wait on the client's own work (signing an offer), never on the clock:
   *  the fake clock stands still while the event loop turns. */
  async function until(condition: () => boolean, what: string): Promise<void> {
    for (let turn = 0; turn < 20_000 && !condition(); turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!condition()) throw new Error(`never happened: ${what}`);
  }

  function abandons(ws) {
    return framesOf(ws, "rtc.abandon");
  }

  function types(ws) {
    return ws.sent.map((frame) => JSON.parse(frame).type);
  }

  function socketsOf(id: string) {
    return FakeWebSocket.instances.filter((ws) => ws.url.includes(id));
  }

  /** The newest socket of the client for `id` is accepted and greeted. */
  function accept(id = hostId) {
    const ws = socketsOf(id).at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...v2,
      scope_id: id,
    });
    return ws;
  }

  function deviceClient(options = {}, id = hostId) {
    return new HostControlClient(id, {
      deviceConnection: true,
      reconnectRandom: () => 0.5,
      ...options,
    });
  }

  const never = () => new Promise(() => {});

  test.each([
    [{ mode: "refuse", reason: "pin_storage_error" }, "pins_unreadable"],
    [{ mode: "refuse", reason: "host_key_substituted" }, "host_refused"],
    [{ mode: "refuse", reason: "host_key_revoked" }, "host_refused"],
    [{ mode: "refuse", reason: "host_key_withheld" }, "host_refused"],
    [
      { mode: "refuse", reason: "browser_identity_unavailable", cause: "identity_unreadable" },
      "identity_unreadable",
    ],
    [
      { mode: "refuse", reason: "browser_identity_unavailable", cause: "identity_missing" },
      "identity_missing",
    ],
    [{ mode: "unpinned", cause: "identity_unreadable" }, "identity_unreadable"],
    [{ mode: "unpinned", cause: "identity_missing" }, "identity_missing"],
    [{ mode: "unpinned", cause: "host_key_missing" }, "host_key_missing"],
    [{ mode: "unpinned", cause: "no_webcrypto" }, "other"],
    [{ mode: "unpinned" }, "other"],
  ])("a trust decision %o gives up with %s, once, before rtc.close", async (decision, reason) => {
    const client = deviceClient({ resolveSignedRtcTrust: async () => decision });
    client.connect();
    const ws = accept();
    await until(() => types(ws).includes("rtc.close"), "the attempt ends");
    // The frame is the reason and the stage reached, and nothing else.
    expect(abandons(ws)).toEqual([{ type: "rtc.abandon", reason, stage: "trust" }]);
    expect(types(ws)).toEqual(["rtc.abandon", "rtc.close"]);
    // Nothing else about the attempt changed: a refusal stays terminal, the
    // rest retry on the schedule.
    expect(client.getState()).toBe("error");
    if (decision.mode === "refuse") expect(client.getSignedRtcRefusal()).toBe(decision.reason);
    else expect(client.getConnectionError()).toBe(STORAGE_READ_RETRYING_MESSAGE);
    client.close();
  });

  test.each([
    { mode: "refuse", reason: "host_key_substituted" },
    { mode: "refuse", reason: "host_key_revoked" },
    { mode: "refuse", reason: "host_key_withheld" },
    { mode: "refuse", reason: "browser_identity_unavailable", cause: "identity_missing" },
    { mode: "refuse", reason: "pin_storage_error" },
  ])("a verdict %o stays terminal: no retry, however long", async (decision) => {
    const client = deviceClient({ resolveSignedRtcTrust: async () => decision });
    client.connect();
    const ws = accept();
    await until(() => types(ws).includes("rtc.close"), "the attempt ends");
    expect(client.getSignedRtcRefusal()).toBe(decision.reason);
    jest.advanceTimersByTime(10 * 60_000);
    window.dispatchEvent(new Event("online"));
    jest.advanceTimersByTime(10 * 60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(types(ws)).not.toContain("rtc.offer");
    client.close();
  });

  test.each([
    "host_key_substituted",
    "host_key_withheld",
  ])("a failed read, then a verdict (%s) on the retry: the verdict is terminal, and no offer ever went out", async (reason) => {
    const decisions = [
      { mode: "refuse", reason: "pin_storage_error", storageReadFailed: true },
      { mode: "refuse", reason },
    ];
    const client = deviceClient({ resolveSignedRtcTrust: async () => decisions.shift() });
    client.connect();
    const first = accept();
    await until(() => types(first).includes("rtc.close"), "the first attempt ends");
    expect(client.getSignedRtcRefusal()).toBeNull();
    jest.advanceTimersByTime(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const second = accept();
    await until(() => types(second).includes("rtc.close"), "the retry ends");
    expect(client.getSignedRtcRefusal()).toBe(reason);
    jest.advanceTimersByTime(10 * 60_000);
    window.dispatchEvent(new Event("online"));
    jest.advanceTimersByTime(10 * 60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(decisions).toEqual([]);
    for (const ws of FakeWebSocket.instances) expect(types(ws)).not.toContain("rtc.offer");
    client.close();
  });

  test("a store that stays unreadable retries on the ordinary backoff, never in a tight loop", async () => {
    let resolutions = 0;
    const client = deviceClient({
      resolveSignedRtcTrust: async () => {
        resolutions += 1;
        return { mode: "refuse", reason: "pin_storage_error", storageReadFailed: true };
      },
    });
    client.connect();
    // The same schedule as any failed attempt: half a second, then twice as
    // long each time (the random factor is 1 here).
    const waits = [500, 1_000, 2_000, 4_000];
    for (const [index, wait] of waits.entries()) {
      const ws = accept();
      await until(() => types(ws).includes("rtc.close"), "the attempt ends");
      expect(resolutions).toBe(index + 1);
      expect(types(ws)).not.toContain("rtc.offer");
      expect(client.getSignedRtcRefusal()).toBeNull();
      jest.advanceTimersByTime(wait - 1);
      expect(FakeWebSocket.instances).toHaveLength(index + 1);
      jest.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(index + 2);
    }
    client.close();
  });

  test("an older server's error reply to the frame changes nothing", async () => {
    // A server from before #182 counts the frame as "other" and, its scope
    // fields missing, answers one `error` frame (invalid_frame).
    for (const decision of [
      { mode: "refuse", reason: "pin_storage_error" },
      { mode: "unpinned", cause: "identity_missing" },
    ]) {
      FakeWebSocket.instances = [];
      const client = deviceClient({ resolveSignedRtcTrust: async () => decision });
      client.connect();
      const ws = accept();
      await until(() => types(ws).includes("rtc.close"), "the attempt ends");
      const before = {
        state: client.getState(),
        refusal: client.getSignedRtcRefusal(),
        error: client.getConnectionError(),
      };
      ws.receive({ type: "error", code: "invalid_frame", frame_type: "rtc.abandon" });
      expect({
        state: client.getState(),
        refusal: client.getSignedRtcRefusal(),
        error: client.getConnectionError(),
      }).toEqual(before);
      expect(types(ws)).toEqual(["rtc.abandon", "rtc.close"]);
      // A refusal still waits for the person; anything else retries on the
      // schedule it had, half a second for a first failure.
      jest.advanceTimersByTime(499);
      expect(FakeWebSocket.instances).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(FakeWebSocket.instances).toHaveLength(decision.mode === "refuse" ? 1 : 2);
      client.close();
    }
  });

  test("a browser that will not create the peer gives up with start_failed", () => {
    const working = globalThis.RTCPeerConnection;
    globalThis.RTCPeerConnection = class {
      constructor() {
        throw new Error("Cannot create so many PeerConnections");
      }
    };
    try {
      const client = deviceClient({
        resolveSignedRtcTrust: async () => ({ mode: "unpinned", cause: "identity_missing" }),
      });
      client.connect();
      const ws = accept();
      // Before, nothing reached the server; now only the reason does.
      expect(ws.sent.map((frame) => JSON.parse(frame))).toEqual([
        { type: "rtc.abandon", reason: "start_failed", stage: "starting" },
      ]);
      client.close();
    } finally {
      globalThis.RTCPeerConnection = working;
    }
  });

  test("an offer that cannot be made gives up with offer_failed", async () => {
    const signed = await signedRtcTrust();
    const client = deviceClient({
      resolveSignedRtcTrust: async () => ({
        mode: "signed",
        capability: {
          ...signed.trust,
          signOffer: async () => {
            throw new Error("signing failed");
          },
        },
      }),
    });
    client.connect();
    const ws = accept();
    await until(() => types(ws).includes("rtc.close"), "the attempt ends");
    expect(abandons(ws)).toEqual([{ type: "rtc.abandon", reason: "offer_failed", stage: "offer" }]);
    expect(types(ws)).toEqual(["rtc.abandon", "rtc.close"]);
    client.close();
  });

  test.each([
    ["timed_out_trust", "trust"],
    ["timed_out_offer", "offer"],
    ["timed_out_endorsements", "endorsements"],
  ])("a deadline that passes while it waits gives up with %s", async (reason, stuckAt) => {
    const signed = await signedRtcTrust();
    let waiting = false;
    const hang = () => {
      waiting = true;
      return never();
    };
    const client = deviceClient({
      connectTimeoutMs: 15_000,
      resolveSignedRtcTrust:
        stuckAt === "trust" ? hang : async () => ({ mode: "signed", capability: signed.trust }),
      loadCarriedEndorsements: stuckAt === "endorsements" ? hang : async () => [],
    });
    const createOffer = FakePeerConnection.prototype.createOffer;
    if (stuckAt === "offer") FakePeerConnection.prototype.createOffer = hang;
    try {
      client.connect();
      const ws = accept();
      await until(() => waiting, `the attempt waits on ${stuckAt}`);
      jest.advanceTimersByTime(14_999);
      expect(ws.sent).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(abandons(ws)).toEqual([{ type: "rtc.abandon", reason, stage: stuckAt }]);
      expect(types(ws)).toEqual(["rtc.abandon", "rtc.close"]);
      client.close();
    } finally {
      FakePeerConnection.prototype.createOffer = createOffer;
    }
  });

  test("a socket replaced while its offer is still being made says replaced, once", () => {
    const client = deviceClient({ resolveSignedRtcTrust: never, silenceSuspectMs: 1_000 });
    client.connect();
    const first = accept();
    FakePeerConnection.instances.at(-1).connectionState = "new";
    // The page wakes after a long silence and redials.
    jest.advanceTimersByTime(1_001);
    window.dispatchEvent(new Event("online"));
    expect(socketsOf(hostId)).toHaveLength(2);
    expect(first.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "rtc.abandon", reason: "replaced", stage: "trust" },
    ]);
    // The new socket throws the half-made peer away and starts again. Its
    // rtc.close is for a peer already accounted for: no second reason.
    const second = accept();
    expect(types(second)).toEqual(["rtc.close"]);
    client.close();
  });

  test("a waiting tab that is shown starts its peer over and says other, at the stage reached", async () => {
    const client = deviceClient({ resolveSignedRtcTrust: never });
    client.connect();
    const ws = accept();
    FakePeerConnection.instances.at(-1).connectionState = "new";
    // Shown while the trust decision is still pending, on a socket the server
    // spoke on just now: the peer is started over on the same socket.
    document.visibilityState = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(abandons(ws)).toEqual([{ type: "rtc.abandon", reason: "other", stage: "trust" }]);
    expect(types(ws)).toEqual(["rtc.abandon", "rtc.close"]);
    expect(socketsOf(hostId)).toHaveLength(1);
    client.close();
  });

  test("its reasons and stages are the server's, so the lists cannot drift apart", () => {
    // ws/host.py reads a reason off its list as "other" and a stage off its
    // list as not given, so a word added on one side alone never reaches the log.
    const source = readFileSync(
      new URL("../../../server/spawn_server/ws/host.py", import.meta.url),
      "utf8",
    );
    const serverList = (name: string) => {
      const match = new RegExp(`^${name} = frozenset\\(\\s*\\{([^}]*)\\}\\s*\\)`, "m").exec(source);
      if (!match?.[1]) throw new Error(`${name} not found in ws/host.py`);
      return [...match[1].matchAll(/"([^"]+)"/g)].map((word) => word[1]).sort();
    };
    expect([...RTC_ABANDON_REASONS].sort()).toEqual(serverList("RTC_ABANDON_REASONS"));
    expect([...RTC_ABANDON_STAGES].sort()).toEqual(serverList("RTC_ABANDON_STAGES"));
  });

  test("an offer that went out is never followed by a reason, whatever happens next", async () => {
    const signed = await signedRtcTrust();
    const client = deviceClient({
      connectTimeoutMs: 15_000,
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
      loadCarriedEndorsements: async () => [],
    });
    client.connect();
    const ws = accept();
    await until(() => types(ws).includes("rtc.offer"), "the offer goes out");
    // No answer, no hello: the deadline passes and the attempt is retried.
    jest.advanceTimersByTime(15_000);
    expect(types(ws)).toEqual(["rtc.offer", "rtc.close"]);
    client.close();
  });

  test("a deliberate close, and a connection that is not a device's own, say nothing", async () => {
    const closing = deviceClient({ resolveSignedRtcTrust: never });
    closing.connect();
    const closed = accept();
    closing.close();
    expect(abandons(closed)).toEqual([]);

    const plain = new HostControlClient(hostId, {
      reconnectRandom: () => 0.5,
      resolveSignedRtcTrust: async () => ({ mode: "refuse", reason: "pin_storage_error" }),
    });
    plain.connect();
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({ type: "rtc.config", enabled: true, ice_servers: [], ...metadata });
    await until(() => types(ws).includes("rtc.close"), "the attempt ends");
    expect(types(ws)).toEqual(["rtc.close"]);
    plain.close();
  });

  /** The account-endorsement fetch exactly as the host connection provider
   *  made it before #182. */
  function previousEndorsementFetch(queryClient, listEdges) {
    return () =>
      queryClient
        .fetchQuery({
          queryKey: ["account-endorsements", accountId],
          queryFn: listEdges,
          staleTime: 0,
        })
        .then((edges) => edges.map((edge) => ({ account_id: accountId, ...edge })));
  }

  /**
   * A tab in the background with two hosts. The network drops, both hosts'
   * peers are rebuilt, and the one endorsement request they share fails; a
   * second later the network is back for good.
   */
  async function networkDropInAHiddenTab(load: "previous" | "current") {
    const signed = await signedRtcTrust();
    document.visibilityState = "hidden";
    const queryClient = new QueryClient({ defaultOptions: appQueryDefaults });
    queryClient.mount();
    const network = { up: false, requests: 0 };
    const listEdges = async () => {
      network.requests += 1;
      if (!network.up) throw new TypeError("Failed to fetch");
      return [];
    };
    const fetchEdges =
      load === "previous"
        ? previousEndorsementFetch(queryClient, listEdges)
        : () => fetchCarriedEndorsements(queryClient, accountId, listEdges);
    const asked = new Map<string, number>();
    const ids = [hostId, destinationHostId];
    const clients = ids.map((id) =>
      deviceClient(
        {
          connectTimeoutMs: 15_000,
          resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
          loadCarriedEndorsements: () => {
            asked.set(id, (asked.get(id) ?? 0) + 1);
            return fetchEdges();
          },
        },
        id,
      ),
    );
    /** Greet each host's newest socket and wait until its attempt has asked
     *  for the endorsements. */
    const attempt = async () => {
      for (const id of ids) {
        const before = asked.get(id) ?? 0;
        accept(id);
        await until(() => (asked.get(id) ?? 0) > before, "the attempt asks for endorsements");
      }
      // Whatever the answer, let it reach the offer.
      for (let turn = 0; turn < 50; turn += 1) await new Promise((r) => setImmediate(r));
    };
    for (const client of clients) client.connect();
    await attempt();
    network.up = true;
    jest.advanceTimersByTime(1_000);
    return { ids, clients, queryClient, network, signed, attempt };
  }

  /** Run the fake clock until every host has opened its next socket. */
  function untilNextSockets(ids: string[]): void {
    const counts = ids.map((id) => socketsOf(id).length);
    for (
      let step = 0;
      step < 100 && ids.some((id, index) => socketsOf(id).length === counts[index]);
      step += 1
    ) {
      jest.advanceTimersToNextTimer();
    }
    expect(ids.map((id) => socketsOf(id).length)).toEqual(counts.map((count) => count + 1));
  }

  test("REPRODUCTION: one failed endorsement fetch in a hidden tab stopped every host's offer until a reload", async () => {
    const { ids, clients, queryClient, network, signed, attempt } =
      await networkDropInAHiddenTab("previous");
    // Three more attempts per host, each on a fresh socket, the network fine.
    for (let round = 0; round < 3; round += 1) {
      untilNextSockets(ids);
      await attempt();
    }
    for (const id of ids) {
      const sockets = socketsOf(id);
      expect(sockets).toHaveLength(4);
      // Never an offer: every attempt was signed and then waited on that one
      // fetch, and its deadline ended it with rtc.close.
      expect(sockets.flatMap((ws) => framesOf(ws, "rtc.offer"))).toEqual([]);
      for (const ws of sockets.slice(0, -1)) {
        expect(types(ws)).toEqual(["rtc.abandon", "rtc.close"]);
        expect(abandons(ws)).toEqual([
          { type: "rtc.abandon", reason: "timed_out_endorsements", stage: "endorsements" },
        ]);
      }
    }
    // And no request for the endorsements since the one that failed.
    expect(network.requests).toBe(1);
    for (const client of clients) client.close();
    queryClient.unmount();

    // A reload: a new page, a new QueryClient. Its first attempt offers.
    document.visibilityState = "visible";
    const reloaded = new QueryClient({ defaultOptions: appQueryDefaults });
    reloaded.mount();
    const fresh = deviceClient({
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
      loadCarriedEndorsements: previousEndorsementFetch(reloaded, async () => []),
    });
    fresh.connect();
    const ws = accept();
    await until(() => types(ws).includes("rtc.offer"), "the reloaded page offers");
    expect(abandons(ws)).toEqual([]);
    fresh.close();
    reloaded.unmount();
  });

  test("RECOVERY: a failed endorsement fetch no longer holds the next attempt", async () => {
    const { ids, clients, queryClient, network, attempt } =
      await networkDropInAHiddenTab("current");
    // The failed fetch did not wait for the tab to be shown: each first
    // attempt offered without the edges, as an offer always could.
    for (const id of ids) {
      expect(types(socketsOf(id)[0])).toEqual(["rtc.offer"]);
    }
    // Say the hosts turn those offers down; each next attempt asks again,
    // and offers with what it got.
    for (const id of ids) {
      const ws = socketsOf(id)[0];
      ws.receive({
        type: "rtc.status",
        session_id: framesOf(ws, "rtc.offer")[0].session_id,
        status: "failed",
        ...v2,
        scope_id: id,
      });
    }
    const before = network.requests;
    untilNextSockets(ids);
    await attempt();
    for (const id of ids) {
      expect(types(socketsOf(id)[1])).toEqual(["rtc.offer"]);
    }
    expect(network.requests).toBeGreaterThan(before);
    for (const client of clients) client.close();
    queryClient.unmount();
    document.visibilityState = "visible";
  });
});

describe("HostControlClient gives every peer the first one's deadline", () => {
  const v2 = { ...metadata, protocol_version: 2 };
  const DEADLINE = 15_000;
  const binding = { binding_nonce: "a".repeat(32), binding_generation: 3 };

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  /** Wait on the client's own work (signing an offer), never on the clock. */
  async function until(condition: () => boolean, what: string): Promise<void> {
    for (let turn = 0; turn < 20_000 && !condition(); turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!condition()) throw new Error(`never happened: ${what}`);
  }

  function types(ws) {
    return ws.sent.map((frame) => JSON.parse(frame).type);
  }

  function accept() {
    const ws = FakeWebSocket.instances.at(-1);
    ws.onopen?.();
    ws.receive({
      type: "rtc.config",
      enabled: true,
      ice_servers: [{ urls: ["turn:relay.example"] }],
      ice_transport_policy: "relay",
      ...v2,
    });
    return ws;
  }

  function hello(pc) {
    pc.channel.onopen?.();
    pc.channel.receive(
      JSON.stringify({
        version: 1,
        type: "hello",
        protocol: HOST_CONTROL_PROTOCOL,
        capabilities: ["session.transport.v1"],
      }),
    );
  }

  /** A device connection whose first peer is ready and bound. */
  async function readyDevice(options = {}) {
    const signed = await signedRtcTrust();
    const client = new HostControlClient(hostId, {
      deviceConnection: true,
      reconnectRandom: () => 0.5,
      resolveSignedRtcTrust: async () => ({ mode: "signed", capability: signed.trust }),
      loadCarriedEndorsements: async () => [],
      ...options,
    });
    client.connect();
    const ws = accept();
    await until(() => types(ws).includes("rtc.offer"), "the first offer goes out");
    const first = FakePeerConnection.instances.at(-1);
    hello(first);
    ws.receive({
      type: "rtc.status",
      session_id: framesOf(ws, "rtc.offer")[0].session_id,
      status: "connected",
      ...binding,
      ...v2,
    });
    expect(client.getState()).toBe("ready");
    return { client, ws, first };
  }

  /** The ways a later peer starts on a signalling socket that is already
   *  open; each resolves with that socket once the later peer exists. */
  const laterPeer = {
    "a rebuild": async ({ client, ws }) => {
      expect(client.rebuildPeer()).toBe(true);
      return ws;
    },
    "an ICE restart that gave up": async ({ ws, first }) => {
      first.connectionState = "failed";
      first.onconnectionstatechange?.();
      await until(
        () => framesOf(ws, "rtc.offer").some((offer) => offer.ice_restart),
        "the ICE restart is offered",
      );
      jest.advanceTimersByTime(10_000);
      return ws;
    },
    "a resume the server did not confirm": async ({ ws }) => {
      ws.onclose?.({ code: 1012 });
      jest.advanceTimersByTime(500);
      const resumed = accept();
      await until(() => types(resumed).includes("rtc.resume"), "the resume is asked for");
      jest.advanceTimersByTime(3_000);
      return resumed;
    },
  };
  /** Failed attempts before the later peer's, so its retry's place in the schedule. */
  const failuresBefore = {
    "a rebuild": 0,
    "an ICE restart that gave up": 0,
    "a resume the server did not confirm": 1,
  };

  test.each(
    Object.keys(laterPeer),
  )("after %s, an offer never answered is given up at the deadline and retried on the schedule", async (how) => {
    const endpoint = await readyDevice();
    const ws = await laterPeer[how](endpoint);
    await until(() => FakePeerConnection.instances.length === 2, "a later peer starts");
    const later = FakePeerConnection.instances[1];
    later.connectionState = "new";
    later.channel.readyState = "connecting";
    await until(
      () =>
        framesOf(ws, "rtc.offer").some(
          (offer) =>
            !offer.ice_restart &&
            offer.session_id !== framesOf(endpoint.ws, "rtc.offer")[0].session_id,
        ),
      "its offer goes out",
    );
    const offer = framesOf(ws, "rtc.offer").at(-1);
    const sockets = FakeWebSocket.instances.length;
    const closes = framesOf(ws, "rtc.close").length;

    // The host never answers it.
    jest.advanceTimersByTime(DEADLINE - 1);
    expect(framesOf(ws, "rtc.close")).toHaveLength(closes);
    jest.advanceTimersByTime(1);
    // Given up as a first peer is: its binding closed ...
    expect(framesOf(ws, "rtc.close").at(-1)).toMatchObject({ session_id: offer.session_id });
    expect(framesOf(ws, "rtc.abandon")).toEqual([]);
    // ... and tried again when the reconnect backoff says, not at once.
    expect(FakeWebSocket.instances).toHaveLength(sockets);
    const wait = backoffDelay(failuresBefore[how], { base: 500, cap: 30_000 }, () => 0.5);
    jest.advanceTimersByTime(wait - 1);
    expect(FakeWebSocket.instances).toHaveLength(sockets);
    jest.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(sockets + 1);
    endpoint.client.close();
  });

  test("a later peer whose offer never went out says why at the deadline, as a first one does", async () => {
    let endorsements = 0;
    const endpoint = await readyDevice({
      loadCarriedEndorsements: () =>
        ++endorsements === 1 ? Promise.resolve([]) : new Promise(() => {}),
    });
    expect(endpoint.client.rebuildPeer()).toBe(true);
    await until(() => endorsements === 2, "the later peer waits on the endorsements");
    const sent = types(endpoint.ws).length;
    jest.advanceTimersByTime(DEADLINE - 1);
    expect(types(endpoint.ws)).toHaveLength(sent);
    jest.advanceTimersByTime(1);
    expect(types(endpoint.ws).slice(sent)).toEqual(["rtc.abandon", "rtc.close"]);
    expect(framesOf(endpoint.ws, "rtc.abandon")).toEqual([
      { type: "rtc.abandon", reason: "timed_out_endorsements", stage: "endorsements" },
    ]);
    endpoint.client.close();
  });

  test("a later peer that connects in time is left alone", async () => {
    const endpoint = await readyDevice();
    expect(endpoint.client.rebuildPeer()).toBe(true);
    await until(() => framesOf(endpoint.ws, "rtc.offer").length === 2, "its offer goes out");
    jest.advanceTimersByTime(DEADLINE - 1_000);
    hello(FakePeerConnection.instances[1]);
    expect(endpoint.client.getState()).toBe("ready");
    const sent = types(endpoint.ws).length;
    jest.advanceTimersByTime(10 * DEADLINE);
    expect(types(endpoint.ws)).toHaveLength(sent);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(endpoint.client.getState()).toBe("ready");
    endpoint.client.close();
  });
});
