import { activeDeviceIdentityAccount, subscribeDeviceIdentityAccount } from "@/lib/crypto/identity";
import { WORKER_NOT_READY_CODE, WorkerBridge } from "@/terminal/transport/bridge";
import { createHostTransport } from "@/terminal/transport/host-transport";
import type {
  HostTransport,
  HostTransportOptions,
  StreamingHostTransport,
} from "@/terminal/transport/types";

interface SharedHostTransport {
  readonly bridge: WorkerBridge;
  readonly transport: StreamingHostTransport;
  refs: number;
  owner: symbol | null;
  readonly ownershipListeners: Map<symbol, (ownsWorker: boolean) => void>;
}

export interface HostTransportLease {
  readonly shared: SharedHostTransport;
  readonly ownerId: symbol;
  release(): void;
  subscribeOwnership(listener: (ownsWorker: boolean) => void): () => void;
}

const registry = new Map<string, SharedHostTransport>();

subscribeDeviceIdentityAccount(() => {
  for (const shared of registry.values()) shared.transport.close();
  registry.clear();
});

function publishOwnership(shared: SharedHostTransport): void {
  for (const [id, listener] of shared.ownershipListeners) listener(id === shared.owner);
}

/**
 * The shared connection to a host, if one is open, without retaining it:
 * something to recognise the same connection by later.
 */
export function peekHostTransport(
  options: Pick<HostTransportOptions, "hostId" | "hostIdentityPublicKey">,
): StreamingHostTransport | null {
  const key = `${activeDeviceIdentityAccount()}:${options.hostId}:${options.hostIdentityPublicKey}`;
  return registry.get(key)?.transport ?? null;
}

/**
 * A screen opened, or tried again, on a connection whose worker document could
 * not be loaded asks for the connection again; its surface then loads the
 * document again (`worker-document.ts`).
 */
export function retryWorkerDocument(transport: HostTransport): void {
  if (transport.state !== "failed" || transport.lastError?.code !== WORKER_NOT_READY_CODE) return;
  transport.close();
  void transport.open().catch(() => {});
}

/** One WKWebView/RTC control channel per host, shared by every mounted consumer. */
export function retainHostTransport(
  options: Omit<HostTransportOptions, "bridge">,
  canOwnWorker = true,
): HostTransportLease {
  const key = `${activeDeviceIdentityAccount()}:${options.hostId}:${options.hostIdentityPublicKey}`;
  let shared = registry.get(key);
  if (!shared) {
    const bridge = new WorkerBridge();
    shared = {
      bridge,
      transport: createHostTransport({ ...options, bridge }),
      refs: 0,
      owner: null,
      ownershipListeners: new Map(),
    };
    registry.set(key, shared);
  }
  shared.refs += 1;
  const ownerId = Symbol(options.hostId);
  if (canOwnWorker) shared.owner ??= ownerId;
  let released = false;

  return {
    shared,
    ownerId,
    subscribeOwnership(listener) {
      if (!canOwnWorker) {
        listener(false);
        return () => undefined;
      }
      shared.ownershipListeners.set(ownerId, listener);
      // A seat can be vacant here. Retaining a lease and subscribing to it are
      // two steps, and when a consumer is swapped for another in the same
      // commit the newcomer retains before the outgoing one releases — so the
      // release finds no listener to hand ownership to and leaves `owner`
      // null. Nothing else ever fills it: every later subscriber would just be
      // told `false` and wait for an owner who is never coming, and the shared
      // worker would stay closed for a host that plainly has a consumer.
      // Whoever notices the vacancy takes it.
      if (shared.owner === null) {
        shared.owner = ownerId;
        publishOwnership(shared);
      } else {
        listener(shared.owner === ownerId);
      }
      return () => shared.ownershipListeners.delete(ownerId);
    },
    release() {
      if (released) return;
      released = true;
      shared.ownershipListeners.delete(ownerId);
      shared.refs -= 1;
      if (shared.refs === 0) {
        shared.transport.close();
        if (registry.get(key) === shared) registry.delete(key);
        return;
      }
      if (shared.owner === ownerId) {
        shared.transport.close();
        shared.owner = shared.ownershipListeners.keys().next().value ?? null;
        publishOwnership(shared);
      }
    },
  };
}
