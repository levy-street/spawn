import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Image, StyleSheet } from "react-native";
import WebView, { type WebViewMessageEvent } from "react-native-webview";
import { subscribeRetirementReason } from "@/data/realtime/lifecycle";
import { deviceIdentityGeneration, subscribeDeviceIdentityAccount } from "@/lib/crypto/identity";
import { WORKER_NOT_READY_CODE } from "@/terminal/transport/bridge";
import { HostControlTransportError } from "@/terminal/transport/host-ctl-codec";
import { createHostConsumerTransport } from "@/terminal/transport/host-transport";
import {
  retainHostTransport,
  retryWorkerDocument,
} from "@/terminal/transport/host-transport-registry";
import type {
  HostTransport,
  HostTransportOptions,
  TransportError,
  TransportState,
  WorkerDiagnostic,
} from "@/terminal/transport/types";
import { isWorkerBootstrapNavigation, WORKER_BASE_URL } from "@/terminal/worker/navigation-policy";
import { WorkerDocument } from "@/terminal/worker/worker-document";
import { TERMINAL_WORKER_HTML } from "@/terminal/worker/worker-html";
import { opacity, spacing } from "@/theme";
import terminalWorkerAsset from "../../assets/terminal/worker.html";

// A future third fallback is serving this immutable asset from the spawn HTTPS origin.
const USE_FILE_WORKER_FALLBACK = false;

export interface HostTransportSurfaceProps extends Omit<HostTransportOptions, "bridge"> {
  /** The authenticated app retains the root; tool surfaces own child channels. */
  connectionOwner?: boolean;
  onTransport(transport: HostTransport): void;
  onStateChange?(state: TransportState): void;
  onError?(error: TransportError): void;
  onDiagnostic?(diagnostic: WorkerDiagnostic): void;
  /** A channel opened after the person was told none would (`on("working")`). */
  onWorking?(): void;
}

export function HostTransportSurface(props: HostTransportSurfaceProps): React.JSX.Element {
  const generation = useSyncExternalStore(
    subscribeDeviceIdentityAccount,
    deviceIdentityGeneration,
    deviceIdentityGeneration,
  );
  return <HostTransportInstance key={generation} {...props} />;
}

function HostTransportInstance({
  hostId,
  hostIdentityPublicKey,
  forceRelay,
  openSignal,
  connectionOwner = false,
  onTransport,
  onStateChange,
  onError,
  onDiagnostic,
  onWorking,
}: HostTransportSurfaceProps): React.JSX.Element | null {
  const webViewRef = useRef<WebView>(null);
  const [workerDocument] = useState(() => new WorkerDocument());
  const [documentKey, setDocumentKey] = useState(0);
  const retiredForBackground = useRef(false);
  const callbacks = useRef({ onTransport, onStateChange, onError, onDiagnostic, onWorking });
  callbacks.current = { onTransport, onStateChange, onError, onDiagnostic, onWorking };
  const lease = useMemo(
    () =>
      retainHostTransport({
        hostId,
        hostIdentityPublicKey,
        ...(forceRelay === undefined ? {} : { forceRelay }),
        ...(openSignal === undefined ? {} : { openSignal }),
      }),
    [forceRelay, hostId, hostIdentityPublicKey, openSignal],
  );
  const { bridge, transport: rootTransport } = lease.shared;
  const transport = useMemo(
    () =>
      connectionOwner
        ? rootTransport
        : createHostConsumerTransport({ hostId, hostIdentityPublicKey, bridge }, rootTransport),
    [bridge, connectionOwner, hostId, hostIdentityPublicKey, rootTransport],
  );
  const [ownsWorker, setOwnsWorker] = useState(lease.shared.owner === lease.ownerId);
  const sendToWorker = useCallback((raw: string) => webViewRef.current?.postMessage(raw), []);

  useEffect(() => lease.subscribeOwnership(setOwnsWorker), [lease]);
  useEffect(() => {
    if (!ownsWorker) return;
    const detach = bridge.attach(sendToWorker, false);
    const end = workerDocument.begin({
      mount: setDocumentKey,
      spent: () => bridge.documentFailed(sendToWorker),
    });
    // Reopened after its loads were spent (a Retry, a new approval).
    const unsubscribe = rootTransport.on("state", (state) => {
      if (state === "signalling") workerDocument.retry();
    });
    return () => {
      unsubscribe();
      end();
      detach();
    };
  }, [bridge, ownsWorker, rootTransport, sendToWorker, workerDocument]);

  useEffect(() => {
    callbacks.current.onTransport(transport);
    const unsubscribers = [
      transport.on("state", (state) => callbacks.current.onStateChange?.(state)),
      transport.on("error", (error) => callbacks.current.onError?.(error)),
      transport.on("diagnostic", (diagnostic) => callbacks.current.onDiagnostic?.(diagnostic)),
      transport.on("working", () => callbacks.current.onWorking?.()),
    ];
    callbacks.current.onStateChange?.(transport.state);
    if (transport !== rootTransport) {
      retryWorkerDocument(rootTransport);
      void transport.open().catch(() => {});
    }
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      if (transport !== rootTransport) transport.close();
      lease.release();
    };
  }, [lease, rootTransport, transport]);

  useEffect(() => {
    if (!ownsWorker) return;
    rootTransport.prepare?.();
    return subscribeRetirementReason((reason) => {
      if (reason === "interface-change") rootTransport.networkChanged?.();
    });
  }, [ownsWorker, rootTransport]);

  const openTransport = useCallback((): void => {
    void rootTransport.open().catch((error: unknown) => {
      // Closed by whoever reopens it (the background, a lost document).
      if (error instanceof HostControlTransportError && error.code === "connection_closed") return;
      // A coded rejection (device_not_trusted above all) keeps its code:
      // rewrapping it generically is what hid the approval ceremony.
      callbacks.current.onError?.({
        code: error instanceof HostControlTransportError ? error.code : "host_transport_open",
        message: error instanceof Error ? error.message : "Host transport failed to open.",
        retryable: true,
      });
    });
  }, [rootTransport]);

  useEffect(() => {
    let backgroundTimer: ReturnType<typeof setTimeout> | null = null;
    let backgroundDeadline: number | null = null;
    const retireBackground = () => {
      if (backgroundDeadline === null || Date.now() < backgroundDeadline) return;
      backgroundDeadline = null;
      backgroundTimer = null;
      retiredForBackground.current = true;
      rootTransport.close();
    };
    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "inactive") return;
      if (nextState === "background") {
        workerDocument.enterBackground();
        if (!workerDocument.loaded || backgroundDeadline !== null || retiredForBackground.current)
          return;
        backgroundDeadline = Date.now() + 3_000;
        backgroundTimer = setTimeout(retireBackground, 3_000);
        return;
      }
      if (backgroundTimer !== null) {
        clearTimeout(backgroundTimer);
        backgroundTimer = null;
      }
      // Native runtimes can pause timers in the background. Retire an expired
      // connection before foreground reopening even if its timer never ran.
      if (backgroundDeadline !== null && Date.now() >= backgroundDeadline) retireBackground();
      backgroundDeadline = null;
      // Back without a document: it is loaded afresh, and the connection is
      // prepared as at mount and opens when it loads.
      if (workerDocument.enterForeground()) {
        if (rootTransport.state === "failed") rootTransport.close();
        rootTransport.prepare?.();
      }
      if (!retiredForBackground.current || !workerDocument.loaded) return;
      retiredForBackground.current = false;
      openTransport();
    });
    return () => {
      if (backgroundTimer !== null) clearTimeout(backgroundTimer);
      backgroundDeadline = null;
      subscription.remove();
    };
  }, [openTransport, rootTransport, workerDocument]);

  const handleMessage = (event: WebViewMessageEvent): void => {
    if (!workerDocument.isCurrent(documentKey)) return;
    try {
      bridge.receive(event.nativeEvent.data);
    } catch (error) {
      callbacks.current.onError?.({
        code: "bridge_protocol",
        message: error instanceof Error ? error.message : "Host worker message failed.",
        retryable: false,
      });
    }
  };

  const handleProcessLost = (): void => {
    // Removing a WebView reports its process lost as well.
    if (!workerDocument.isCurrent(documentKey)) return;
    if (workerDocument.loaded) {
      rootTransport.close();
      bridge.setReady(sendToWorker, false);
      // A first load again: the connection is prepared as at mount, whenever
      // the document is loaded now (also while `inactive`), so that a spent
      // row fails it. In the background both wait for the return.
      if (AppState.currentState !== "background") rootTransport.prepare?.();
      else retiredForBackground.current = true;
    }
    workerDocument.didLose();
  };

  if (!ownsWorker) return null;

  const fileWorkerUrl = USE_FILE_WORKER_FALLBACK
    ? Image.resolveAssetSource(terminalWorkerAsset).uri
    : null;
  const source = fileWorkerUrl
    ? { uri: fileWorkerUrl }
    : { html: TERMINAL_WORKER_HTML, baseUrl: WORKER_BASE_URL };

  return (
    <WebView
      key={documentKey}
      ref={webViewRef}
      source={source}
      style={styles.hiddenWorker}
      // The library wraps the web view in a container of its own that grows to
      // fill its column; positioned like the worker itself, it takes no room
      // from whatever screen hosts the transport.
      containerStyle={styles.hiddenWorker}
      accessible={false}
      pointerEvents="none"
      originWhitelist={["*"]}
      scrollEnabled={false}
      bounces={false}
      allowsLinkPreview={false}
      setSupportMultipleWindows={false}
      javaScriptCanOpenWindowsAutomatically={false}
      onShouldStartLoadWithRequest={(request) =>
        isWorkerBootstrapNavigation(request, fileWorkerUrl)
      }
      onOpenWindow={() => undefined}
      onMessage={handleMessage}
      onLoad={() => {
        if (!workerDocument.isCurrent(documentKey)) return;
        workerDocument.didLoad();
        // Loaded after all, once its loads were spent.
        if (
          rootTransport.state === "failed" &&
          rootTransport.lastError?.code === WORKER_NOT_READY_CODE
        )
          rootTransport.close();
        if (AppState.currentState === "active") {
          bridge.setReady(sendToWorker, true);
          // Opened now: the next background retires it as usual.
          retiredForBackground.current = false;
          openTransport();
        } else {
          // An approval retry may already be awaiting this document. Retire it
          // before releasing readiness so loading behind the app cannot open RTC.
          rootTransport.close();
          retiredForBackground.current = true;
          bridge.setReady(sendToWorker, true);
        }
      }}
      onError={() => {
        if (workerDocument.isCurrent(documentKey)) workerDocument.didFail();
      }}
      onContentProcessDidTerminate={handleProcessLost}
      onRenderProcessGone={handleProcessLost}
    />
  );
}

const styles = StyleSheet.create({
  hiddenWorker: {
    position: "absolute",
    width: spacing.px,
    height: spacing.px,
    opacity: opacity.hidden,
  },
});
