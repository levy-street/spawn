/**
 * The browser half of "a window keeps its identity when it moves": the warm
 * terminal for a window follows it to another host as a new Terminal on that
 * host, and only the device that moved it takes the display there and types.
 *
 * Rendered for real — React, React Query and the pool — with the Terminal
 * itself replaced by a stand-in that records how it was mounted and reports
 * transport and display state the way the real one does. Web unit tests run
 * under bun with no DOM, so a small one is put in place below: enough of
 * Node, Element and Document for React DOM to mount <div>s and portals.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, jest, mock, test } from "bun:test";
import {
  forwardRef,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import type { Session } from "@/lib/api";
import { RemoteDaemonChannel } from "@/lib/daemon-channel";
import type { DaemonConnection, DaemonSnapshot } from "@/lib/daemon-connection";
import type { DisplayControlState } from "@/lib/ws";
import type { SessionConnectionInfo } from "./ConnectionChip";
import type { TerminalHandle, TerminalProps } from "./Terminal";
import { useSessionSocket } from "./useSessionSocket";

// ---------- a DOM just big enough for React DOM ----------

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeDocument | null,
  ) {}
  get parentElement(): FakeNode | null {
    return this.parentNode;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  appendChild(child: FakeNode): FakeNode {
    child.parentNode?.removeChild(child);
    this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }
  insertBefore(child: FakeNode, before: FakeNode | null): FakeNode {
    if (before === null) return this.appendChild(child);
    child.parentNode?.removeChild(child);
    this.childNodes.splice(this.childNodes.indexOf(before), 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: FakeNode): FakeNode {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  contains(other: FakeNode | null): boolean {
    for (let node = other; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  set textContent(_value: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class FakeElement extends FakeNode {
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
  }
  get tagName(): string {
    return this.nodeName;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
}

class FakeDocument extends FakeNode {
  readonly body: FakeElement;
  readonly documentElement: FakeElement;
  readonly activeElement = null;
  readonly visibilityState = "visible";
  defaultView: unknown = null;
  constructor() {
    super(9, "#document", null);
    this.documentElement = new FakeElement("html", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.body);
  }
  createElement(tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
  createElementNS(_namespace: string, tagName: string): FakeElement {
    return new FakeElement(tagName, this);
  }
  createTextNode(): FakeNode {
    return new FakeNode(3, "#text", this);
  }
  hasFocus(): boolean {
    return false;
  }
}

const fakeDocument = new FakeDocument();
const fakeWindow = {
  document: fakeDocument,
  HTMLIFrameElement: class {},
  addEventListener() {},
  removeEventListener() {},
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
fakeDocument.defaultView = fakeWindow;

// ---------- the Terminal, as the pool sees it ----------

/** `props` are the latest, for the callbacks; the host and the claim are
 *  read at mount, as the real Terminal reads them. */
type Mount = {
  readonly props: TerminalProps;
  hostId: string | null;
  claimDisplayOnOpen: boolean;
  unmounted: boolean;
};
const mounts: Mount[] = [];
const typed: string[] = [];

mock.module("./Terminal", () => {
  return {
    Terminal: forwardRef(function FakeTerminal(props: TerminalProps, ref: Ref<TerminalHandle>) {
      // Read at mount, as the real one reads them.
      const mountedWith = useRef({
        hostId: props.hostId,
        claimDisplayOnOpen: props.claimDisplayOnOpen ?? true,
      });
      const latest = useRef(props);
      latest.current = props;
      useImperativeHandle(
        ref,
        () =>
          ({
            sendInput: (bytes: Uint8Array | string) =>
              typed.push(typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes)),
            focus: () => {},
          }) as unknown as TerminalHandle,
        [],
      );
      useEffect(() => {
        const entry: Mount = {
          get props() {
            return latest.current;
          },
          ...mountedWith.current,
          unmounted: false,
        };
        mounts.push(entry);
        return () => {
          entry.unmounted = true;
        };
      }, []);
      return null;
    }),
  };
});

// ---------- fixtures ----------

const WINDOW = "11111111-1111-4111-8111-111111111111";
const DREAM = "22222222-2222-4222-8222-222222222222";
const MAC = "33333333-3333-4333-8333-333333333333";

function row(hostId: string): Session {
  return {
    id: WINDOW,
    name: null,
    host_id: hostId,
    host_name: hostId === DREAM ? "dream" : "mac",
    cwd: "/repo",
    status: "running",
    started_at: "2026-10-03T00:00:00Z",
    exited_at: null,
    exit_code: null,
    last_output_at: null,
    last_input_at: null,
    last_activity_at: null,
    activity_state: "quiet",
    activity_label: "Quiet",
    foreground_command: "zsh",
    agent_id: null,
    agent_session_id: null,
    attention_seen_at: null,
    flag: null,
  };
}

function open(hostId: string): SessionConnectionInfo {
  return { socketState: "open", v3: true, dcOpen: true, hostId } as SessionConnectionInfo;
}

function display(owner: boolean): DisplayControlState {
  return { owner, cols: 80, rows: 24, viewers: 2 };
}

type Modules = {
  act: typeof import("react").act;
  createElement: typeof import("react").createElement;
  StrictMode: typeof import("react").StrictMode;
  useState: typeof import("react").useState;
  createRoot: typeof import("react-dom/client").createRoot;
  QueryClient: typeof import("@tanstack/react-query").QueryClient;
  QueryClientProvider: typeof import("@tanstack/react-query").QueryClientProvider;
  useQuery: typeof import("@tanstack/react-query").useQuery;
  provider: typeof import("./LiveTerminalProvider");
  drain: typeof import("@/hooks/usePendingLaunchDrain");
  incarnation: typeof import("./incarnation");
  pending: typeof import("@/components/workspace/pending-launch");
};
let m: Modules;
const saved: Record<string, unknown> = {};
const GLOBALS = ["window", "document", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame"];

beforeAll(async () => {
  const g = globalThis as Record<string, unknown>;
  for (const key of GLOBALS) saved[key] = g[key];
  g.window = fakeWindow;
  g.document = fakeDocument;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
  const react = await import("react");
  const query = await import("@tanstack/react-query");
  m = {
    act: react.act,
    createElement: react.createElement,
    StrictMode: react.StrictMode,
    useState: react.useState,
    createRoot: (await import("react-dom/client")).createRoot,
    QueryClient: query.QueryClient,
    QueryClientProvider: query.QueryClientProvider,
    useQuery: query.useQuery,
    provider: await import("./LiveTerminalProvider"),
    drain: await import("@/hooks/usePendingLaunchDrain"),
    incarnation: await import("./incarnation"),
    pending: await import("@/components/workspace/pending-launch"),
  };
});

afterAll(() => {
  const g = globalThis as Record<string, unknown>;
  for (const key of GLOBALS) {
    if (saved[key] === undefined) delete g[key];
    else g[key] = saved[key];
  }
});

beforeEach(() => {
  mounts.length = 0;
  typed.length = 0;
  m.pending.pendingLaunch.clear(WINDOW);
  m.incarnation.openIntent.clear(m.incarnation.incarnationKey(WINDOW, MAC));
});

/** React Query tells its observers on a timer of its own; let it, inside the
 *  act that caused it, so the assertions see what a person would. */
async function settle(work: () => void): Promise<void> {
  await m.act(async () => {
    work();
    for (let tick = 0; tick < 3; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

/** One pane showing the window, wired as the workspace grid wires it: the
 *  pool's live terminal, and the drain that types a queued launch. `retry` is
 *  the query client's (the app's own is 1); `strict` renders under React's
 *  StrictMode, as a development build of the app does. */
async function renderPane(
  initialHost: string,
  { retry = false, strict = false }: { retry?: number | false; strict?: boolean } = {},
) {
  const { createElement: h, createRoot, QueryClient, QueryClientProvider, useQuery } = m;
  const client = new QueryClient({ defaultOptions: { queries: { retry } } });
  client.setQueryData(["session", WINDOW], row(initialHost));
  const seen: { live: ReturnType<typeof m.provider.useLiveTerminal> | null } = { live: null };
  const shown = { set: (_visible: boolean) => {}, replace: () => {} };

  function Pane(): ReactNode {
    const live = m.provider.useLiveTerminal(WINDOW);
    const session = useQuery<Session>({
      queryKey: ["session", WINDOW],
      queryFn: () => Promise.reject(new Error("not fetched by the pane")),
      enabled: false,
    }).data;
    m.drain.usePendingLaunchDrain({
      sessionId: WINDOW,
      session,
      connInfo: live.connInfo,
      displayState: live.displayState,
      getHandle: live.getHandle,
    });
    seen.live = live;
    return h("div", { ref: live.attach });
  }

  /** The workspace around the pane: switching away parks its terminal in
   *  the pool, still connected, with no pane on screen. */
  function Screen(): ReactNode {
    const [visible, setVisible] = m.useState(true);
    // A new pane in the old one's place, in the same render.
    const [pane, setPane] = m.useState(0);
    shown.set = setVisible;
    shown.replace = () => setPane((n) => n + 1);
    return visible ? h(Pane, { key: pane }) : null;
  }

  const root = createRoot(fakeDocument.createElement("div") as unknown as HTMLElement);
  const tree = h(
    QueryClientProvider,
    { client },
    h(m.provider.LiveTerminalProvider, null, h(Screen)),
  );
  await settle(() => {
    root.render(strict ? h(m.StrictMode, null, tree) : tree);
  });
  const current = () => {
    const mount = mounts.at(-1);
    if (!mount) throw new Error("no terminal mounted");
    return mount;
  };
  return {
    client,
    seen,
    current,
    /** The current terminal reports, as the real one does over its transport. */
    report: async (info: SessionConnectionInfo | null, owner?: boolean) => {
      await settle(() => {
        if (info) current().props.onConnectionInfo?.(info);
        if (owner !== undefined) current().props.onDisplayControl?.(display(owner));
      });
    },
    show: async (visible: boolean) => {
      await settle(() => shown.set(visible));
    },
    replace: async () => {
      await settle(() => shown.replace());
    },
    moveTo: async (hostId: string) => {
      await settle(() => {
        client.setQueryData(["session", WINDOW], row(hostId));
      });
    },
    unmount: async () => {
      await settle(() => root.unmount());
    },
  };
}

describe("a warm terminal whose window moves to another host", () => {
  test("is replaced by one on the new host that follows without taking control", async () => {
    const pane = await renderPane(DREAM);
    expect(mounts).toHaveLength(1);
    // Opened here: the first incarnation is an opening, and claims.
    expect(pane.current().hostId).toBe(DREAM);
    expect(pane.current().claimDisplayOnOpen).toBe(true);
    await pane.report(open(DREAM), true);
    expect(pane.seen.live?.connInfo?.hostId).toBe(DREAM);

    // Another device moved it.
    await pane.moveTo(MAC);
    expect(mounts).toHaveLength(2);
    expect(mounts[0].unmounted).toBe(true);
    expect(pane.current().unmounted).toBe(false);
    expect(pane.current().hostId).toBe(MAC);
    expect(pane.current().claimDisplayOnOpen).toBe(false);
    // What the old worker said about its transport and display went with it.
    expect(pane.seen.live?.connInfo).toBeNull();
    expect(pane.seen.live?.displayState).toBeNull();

    // A newer row naming the same host changes nothing: one remount per move.
    await pane.moveTo(MAC);
    expect(mounts).toHaveLength(2);
    await pane.unmount();
  });

  test("takes control and types the launch on the device that moved it", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);

    // What moveToHost does: the intent before the request, the launch for the
    // new host after the response, then the caches.
    const key = m.incarnation.incarnationKey(WINDOW, MAC);
    m.incarnation.openIntent.mark(key);
    m.pending.pendingLaunch.set(WINDOW, MAC, "claude --session-id new");
    await pane.moveTo(MAC);
    expect(pane.current().hostId).toBe(MAC);
    expect(pane.current().claimDisplayOnOpen).toBe(true);
    // Consumed by the terminal it was for, so a later move cannot inherit it.
    expect(m.incarnation.openIntent.has(key)).toBe(false);

    // Typed only once this view holds the new host's display.
    await pane.report(open(MAC), false);
    expect(typed).toEqual([]);
    await pane.report(null, true);
    expect(typed).toEqual(["claude --session-id new\r"]);
    await pane.report(open(MAC), true);
    expect(typed).toHaveLength(1);
    await pane.unmount();
  });

  test("never types a launch queued for the incarnation it left", async () => {
    const pane = await renderPane(DREAM);
    // A restart from this tab while another device held the display: the
    // resume waits for this view to take control.
    m.pending.pendingLaunch.set(WINDOW, DREAM, "claude --resume old");
    await pane.report(open(DREAM), false);
    expect(typed).toEqual([]);

    await pane.moveTo(MAC);
    // Followed, and later taken control of here: the resume was for dream's
    // shell and is not typed into mac's.
    await pane.report(open(MAC), true);
    expect(typed).toEqual([]);
    // And moving back does not revive it for dream's next shell.
    await pane.moveTo(DREAM);
    await pane.report(open(DREAM), true);
    expect(typed).toEqual([]);
    expect(m.pending.pendingLaunch.has(WINDOW, DREAM)).toBe(false);
    await pane.unmount();
  });
});

describe("a parked terminal whose window moves", () => {
  test("follows it in the pool and drops the launch queued for the host it left", async () => {
    const pane = await renderPane(DREAM);
    m.pending.pendingLaunch.set(WINDOW, DREAM, "claude --resume old");
    await pane.report(open(DREAM), false);
    // Switched to another workspace: no pane, the terminal stays warm.
    await pane.show(false);
    expect(pane.current().unmounted).toBe(false);

    await pane.moveTo(MAC);
    expect(pane.current().hostId).toBe(MAC);
    expect(pane.current().claimDisplayOnOpen).toBe(false);
    await pane.moveTo(DREAM);
    expect(mounts).toHaveLength(3);

    // Back on screen, on dream's next shell, holding its display: nothing of
    // the old one's is typed.
    await pane.show(true);
    await pane.report(open(DREAM), true);
    expect(typed).toEqual([]);
    await pane.unmount();
  });
});

describe("a terminal that missed the move's data frame", () => {
  test("refetches the window's row once when a newer list names another host", async () => {
    const pane = await renderPane(DREAM);
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response(JSON.stringify(row(MAC)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    try {
      // The list is newer than the row and says the window runs on mac.
      await settle(() => {
        pane.client.setQueryData(["sessions"], [row(MAC)], {
          updatedAt: Date.now() + 1_000,
        });
      });
      await settle(() => {});
      expect(fetched).toEqual([`/api/sessions/${WINDOW}`]);
      // The row, not the list, moved the terminal — and the follower does not claim.
      expect(pane.current().hostId).toBe(MAC);
      expect(pane.current().claimDisplayOnOpen).toBe(false);
      expect(mounts).toHaveLength(2);
    } finally {
      globalThis.fetch = realFetch;
      await pane.unmount();
    }
  });

  test("is never moved by a list that predates the row", async () => {
    const pane = await renderPane(MAC);
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    try {
      // A list response that left the server before the move.
      await settle(() => {
        pane.client.setQueryData(["sessions"], [row(DREAM)], { updatedAt: 1 });
      });
      expect(fetched).toEqual([]);
      expect(pane.current().hostId).toBe(MAC);
      expect(mounts).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
      await pane.unmount();
    }
  });
});

describe("a terminal whose session the server no longer has (#189)", () => {
  const ROW = `/api/sessions/${WINDOW}`;
  const gone = () =>
    new Response(JSON.stringify({ detail: "session not found" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });

  /** Every lookup of the row gets `answer` while `work` runs; the real fetch
   *  is put back afterwards. */
  async function lookups(
    answer: () => Promise<Response>,
    work: (fetched: string[]) => Promise<void>,
  ): Promise<void> {
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetched.push(String(input));
      return answer();
    }) as typeof fetch;
    try {
      await work(fetched);
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  test("closed from its pane: let go of on the first answer, not parked", async () => {
    // The app's own retry, so the release can be seen not to wait for it.
    const pane = await renderPane(DREAM, { retry: 1 });
    await pane.report(open(DREAM), true);
    try {
      await lookups(
        async () => gone(),
        async (fetched) => {
          // What "Close session" does once the server has deleted it: the
          // row is dropped, and the pane leaves the workspace.
          await settle(() => pane.client.removeQueries({ queryKey: ["session", WINDOW] }));
          await pane.show(false);
          await settle(() => {});
          expect(fetched).toEqual([ROW]);
          expect(mounts).toHaveLength(1);
          expect(mounts[0].unmounted).toBe(true);
        },
      );
    } finally {
      await pane.unmount();
      pane.client.clear();
    }
  });

  test("deleted on another device while a pane shows it: stops at once, let go of when the pane goes", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);
    try {
      await lookups(
        async () => gone(),
        async (fetched) => {
          // The data frame for the deletion refetches the row.
          await settle(() => {
            void pane.client.invalidateQueries({ queryKey: ["session", WINDOW] });
          });
          await settle(() => {});
          expect(fetched).toEqual([ROW]);
          // Still on screen, so still mounted — but told not to attach.
          expect(mounts).toHaveLength(1);
          expect(pane.current().unmounted).toBe(false);
          expect(pane.current().props.sessionGone).toBe(true);

          await pane.show(false);
          expect(mounts).toHaveLength(1);
          expect(mounts[0].unmounted).toBe(true);
        },
      );
    } finally {
      await pane.unmount();
    }
  });

  test("a lookup that fails any other way changes nothing", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);
    try {
      for (const answer of [
        () => Promise.reject(new TypeError("Failed to fetch")),
        async () => new Response("{}", { status: 503 }),
        async () => new Response("{}", { status: 500 }),
      ]) {
        await lookups(answer, async (fetched) => {
          await settle(() => {
            void pane.client.invalidateQueries({ queryKey: ["session", WINDOW] });
          });
          await settle(() => {});
          expect(fetched).toEqual([ROW]);
        });
        expect(pane.current().props.sessionGone).toBeFalsy();
      }
      // Parked as ever, the same terminal, still told to attach.
      await pane.show(false);
      expect(mounts).toHaveLength(1);
      expect(pane.current().unmounted).toBe(false);
      expect(pane.current().props.sessionGone).toBeFalsy();
    } finally {
      await pane.unmount();
    }
  });

  test("a session that exits is kept warm as before", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);
    await settle(() => {
      pane.client.setQueryData(["session", WINDOW], { ...row(DREAM), status: "exited" });
    });
    await pane.show(false);
    expect(mounts).toHaveLength(1);
    expect(pane.current().unmounted).toBe(false);
    expect(pane.current().props.sessionGone).toBeFalsy();
    await pane.unmount();
  });

  test("only the server's own answer counts: a 404 from anything else changes nothing", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);
    try {
      for (const answer of [
        // A route a stale page no longer matches, as the API server says it.
        async () =>
          new Response(JSON.stringify({ detail: "Not Found" }), {
            status: 404,
            headers: { "Content-Type": "application/json" },
          }),
        // A proxy or the web server's own page.
        async () => new Response("<html><body>404</body></html>", { status: 404 }),
      ]) {
        await lookups(answer, async (fetched) => {
          await settle(() => {
            void pane.client.invalidateQueries({ queryKey: ["session", WINDOW] });
          });
          await settle(() => {});
          expect(fetched).toEqual([ROW]);
        });
        expect(pane.current().props.sessionGone).toBeFalsy();
      }
      await pane.show(false);
      expect(mounts).toHaveLength(1);
      expect(pane.current().unmounted).toBe(false);
    } finally {
      await pane.unmount();
    }
  });

  test("deleted while this tab missed the data frame: a newer list without it is enough", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);
    await pane.show(false);
    try {
      await lookups(
        async () => gone(),
        async (fetched) => {
          // The session list a screen polls comes back without the session;
          // nothing told this tab the row changed.
          await settle(() => {
            pane.client.setQueryData(["sessions"], [], { updatedAt: Date.now() + 1_000 });
          });
          await settle(() => {});
          expect(fetched).toEqual([ROW]);
          expect(mounts).toHaveLength(1);
          expect(mounts[0].unmounted).toBe(true);
        },
      );
    } finally {
      await pane.unmount();
    }
  });

  test("a list that merely lacks it costs one lookup, and a session that exists stays", async () => {
    const pane = await renderPane(DREAM);
    await pane.report(open(DREAM), true);
    await pane.show(false);
    try {
      await lookups(
        async () =>
          new Response(JSON.stringify(row(DREAM)), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        async (fetched) => {
          await settle(() => {
            pane.client.setQueryData(["sessions"], [], { updatedAt: Date.now() + 1_000 });
          });
          await settle(() => {});
          await settle(() => {});
          expect(fetched).toEqual([ROW]);
        },
      );
      expect(mounts).toHaveLength(1);
      expect(pane.current().unmounted).toBe(false);
      expect(pane.current().props.sessionGone).toBeFalsy();
    } finally {
      await pane.unmount();
    }
  });

  test("let go of and shown again in one render, it is still let go of when the pane goes", async () => {
    // StrictMode runs a new pane's effects twice, as a development build
    // does: its claim, its release, its claim again, all in one render.
    const pane = await renderPane(DREAM, { strict: true });
    await pane.report(open(DREAM), true);
    try {
      await lookups(
        async () => gone(),
        async () => {
          await settle(() => {
            void pane.client.invalidateQueries({ queryKey: ["session", WINDOW] });
          });
          await settle(() => {});
          expect(pane.current().props.sessionGone).toBe(true);
          // Another pane takes this one's place.
          await pane.replace();
          await settle(() => {});
          expect(pane.current().unmounted).toBe(false);
          await pane.show(false);
          await settle(() => {});
          // Nothing is left parked: every terminal mounted for it has gone.
          expect(mounts.filter((mount) => !mount.unmounted)).toHaveLength(0);
        },
      );
    } finally {
      await pane.unmount();
    }
  });
});

test("an attach reply belongs to the exact attempt and run that received it", async () => {
  jest.useFakeTimers();
  const settle = (work: () => void) => m.act(work);
  let session = row(DREAM);
  let refused = false;
  let failCreation = false;
  const pairs: RemoteDaemonChannel[] = [];
  const connection: DaemonConnection = {
    getSnapshot: () => ({
      state: "ready",
      generation: null,
      capabilities: [],
      refusal: null,
      trust: null,
    }),
    subscribe: () => () => {},
    createChannel: (label) => {
      if (failCreation) throw new Error("closed");
      const channel = new RemoteDaemonChannel(label, () => {});
      pairs.push(channel);
      return channel;
    },
    retry: () => {},
  };
  function View() {
    const socket = useSessionSocket({
      sessionId: session.id,
      sessionStatus: session,
      connection,
      onData: () => {},
    });
    refused = socket.sessionNotRunning;
    return null;
  }
  const root = m.createRoot(fakeDocument.createElement("div") as unknown as HTMLElement);
  const render = () => settle(() => root.render(m.createElement(View)));
  const ctl = () => pairs.at(-1)!;
  const frame = {
    version: 1,
    kind: "event",
    event: "attach_refused",
    reason: "session_not_running",
  };
  const send = (data: unknown) =>
    settle(() => {
      ctl().opened();
      ctl().receive(JSON.stringify(data));
    });
  // After a failed attempt only the retry timer starts the next one.
  const retry = () => settle(() => jest.advanceTimersToNextTimer());
  try {
    await render();
    for (const change of [
      { version: "1" },
      { kind: "response" },
      { event: "other" },
      { reason: "unknown" },
    ]) {
      await send({ ...frame, ...change });
      expect(refused).toBe(false);
    }
    for (const outcome of ["close", "error", "unknown", "create failed"]) {
      await send(frame);
      await settle(() => ctl().retired());
      expect(refused).toBe(true);
      const stale = ctl();
      failCreation = outcome === "create failed";
      await retry();
      failCreation = false;
      if (outcome === "error") {
        await settle(() =>
          ctl().onerror?.call(
            ctl() as unknown as RTCDataChannel,
            new Event("error") as RTCErrorEvent,
          ),
        );
      } else if (outcome !== "create failed") {
        if (outcome === "unknown") await send({ ...frame, reason: "unknown" });
        await settle(() => ctl().retired());
      }
      expect(refused).toBe(false);
      await retry();
      await settle(() =>
        stale.onmessage?.call(
          stale as unknown as RTCDataChannel,
          new MessageEvent("message", { data: JSON.stringify(frame) }),
        ),
      );
      expect(refused).toBe(false);
    }
    for (const change of [
      { started_at: new Date(0).toISOString() },
      { host_id: MAC },
      { id: MAC },
    ]) {
      await send(frame);
      expect(refused).toBe(true);
      const old = ctl();
      session = { ...session, ...change };
      await render();
      expect(refused).toBe(false);
      await settle(() => old.receive(JSON.stringify(frame)));
      expect(refused).toBe(false);
      await settle(() => ctl().retired());
      await retry();
    }
  } finally {
    await settle(() => root.unmount());
    jest.useRealTimers();
  }
});

describe("a terminal's retries wait their turn (#184)", () => {
  const REFUSAL = JSON.stringify({
    version: 1,
    kind: "event",
    event: "attach_refused",
    reason: "session_not_running",
  });

  /** One terminal on a shared connection that the test publishes for, with
   *  the clock in the test's hands. */
  async function attach() {
    const settle = (work: () => void) => m.act(work);
    let snapshot: DaemonSnapshot = {
      state: "ready",
      generation: "peer-1",
      capabilities: [],
      refusal: null,
      trust: null,
      info: { kind: "direct", rttMs: 20, protocol: "udp" },
    };
    const listeners = new Set<() => void>();
    const channels: RemoteDaemonChannel[] = [];
    const connection: DaemonConnection = {
      getSnapshot: () => snapshot,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      createChannel: (label) => {
        const channel = new RemoteDaemonChannel(label, () => {});
        channels.push(channel);
        return channel;
      },
      retry: () => {},
    };
    let session = row(DREAM);
    let notRunning = false;
    // As Terminal has it: off once its session is gone (`sessionGone`).
    let enabled = true;
    function View() {
      const socket = useSessionSocket({
        sessionId: session.id,
        sessionStatus: session,
        connection,
        enabled,
        onData: () => {},
      });
      notRunning = socket.sessionNotRunning;
      return null;
    }
    const root = m.createRoot(fakeDocument.createElement("div") as unknown as HTMLElement);
    const render = () => settle(() => root.render(m.createElement(View)));
    await render();
    const attempts = () => channels.filter((channel) => channel.label.startsWith("spawn.pty/"));
    return {
      attempts: () => attempts().length,
      notRunning: () => notRunning,
      /** The daemon answers the latest attempt, if it says anything, and
       *  closes it. */
      fail: (answer: "session_not_running" | "nothing") =>
        settle(() => {
          const ctl = channels.at(-1);
          if (!ctl) throw new Error("no attempt");
          ctl.opened();
          if (answer === "session_not_running") ctl.receive(REFUSAL);
          ctl.retired();
        }),
      publish: (next: Partial<DaemonSnapshot>) =>
        settle(() => {
          snapshot = { ...snapshot, ...next };
          for (const listener of [...listeners]) listener();
        }),
      /** The next attempt starts exactly `ms` after now, and not before. */
      expectWait: async (ms: number) => {
        const before = attempts().length;
        await settle(() => jest.advanceTimersByTime(ms - 1));
        expect(attempts()).toHaveLength(before);
        await settle(() => jest.advanceTimersByTime(1));
        expect(attempts()).toHaveLength(before + 1);
      },
      rerender: (next: Partial<Session> = {}) => {
        session = { ...session, ...next };
        return render();
      },
      /** The pool has learned the session is gone. */
      gone: () => {
        enabled = false;
        return render();
      },
      advance: (ms: number) => settle(() => jest.advanceTimersByTime(ms)),
      unmount: () => settle(() => root.unmount()),
    };
  }

  async function withTerminal(work: (view: Awaited<ReturnType<typeof attach>>) => Promise<void>) {
    jest.useFakeTimers();
    let view: Awaited<ReturnType<typeof attach>> | null = null;
    try {
      view = await attach();
      await work(view);
    } finally {
      await view?.unmount();
      jest.useRealTimers();
    }
  }

  test("a running session's attempts back off exactly as before", async () => {
    await withTerminal(async (view) => {
      // The first attach does not wait.
      expect(view.attempts()).toBe(1);
      for (const ms of [500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000, 10_000]) {
        await view.fail("nothing");
        expect(view.notRunning()).toBe(false);
        await view.expectWait(ms);
      }
    });
  });

  test("after a failed attempt the connection's news starts nothing; the timer does", async () => {
    await withTerminal(async (view) => {
      for (const answer of ["nothing", "session_not_running"] as const) {
        await view.fail(answer);
        const attempts = view.attempts();
        for (let tick = 0; tick < 20; tick += 1) {
          await view.publish({ info: { kind: "direct", rttMs: 21 + tick, protocol: "udp" } });
        }
        expect(view.attempts()).toBe(attempts);
        // Nor did the news start the wait over: it ends when it would have.
        await view.expectWait(answer === "nothing" ? 500 : 1_000);
      }
    });
  });

  test("a session the host does not run is retried at most every five minutes", async () => {
    await withTerminal(async (view) => {
      const waits = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000];
      for (const ms of [...waits, 300_000, 300_000, 300_000]) {
        await view.fail("session_not_running");
        // The notice is what it was.
        expect(view.notRunning()).toBe(true);
        await view.expectWait(ms);
      }
      // Any other answer is the last one: the cap is ten seconds again.
      await view.fail("nothing");
      expect(view.notRunning()).toBe(false);
      await view.expectWait(10_000);
      await view.fail("session_not_running");
      await view.expectWait(300_000);
    });
  });

  test("a new run of the session is tried at once, and from the shortest wait", async () => {
    await withTerminal(async (view) => {
      for (let refusal = 0; refusal < 9; refusal += 1) {
        await view.fail("session_not_running");
        await view.expectWait(Math.min(300_000, 500 * 2 ** refusal));
      }
      await view.fail("session_not_running");
      const attempts = view.attempts();
      // The same row again changes nothing.
      await view.rerender();
      expect(view.attempts()).toBe(attempts);
      // Restarted from another device: the host's answer was about the old run.
      await view.rerender({ started_at: "2026-10-04T00:00:00Z" });
      expect(view.attempts()).toBe(attempts + 1);
      expect(view.notRunning()).toBe(false);
      await view.fail("session_not_running");
      expect(view.notRunning()).toBe(true);
      await view.expectWait(500);
    });
  });

  test("a connection that left ready and came back, or was replaced, is tried at once", async () => {
    await withTerminal(async (view) => {
      for (let refusal = 0; refusal < 8; refusal += 1) {
        await view.fail("session_not_running");
        await view.expectWait(Math.min(300_000, 500 * 2 ** refusal));
      }
      await view.fail("session_not_running");
      let attempts = view.attempts();
      await view.publish({ state: "connecting", generation: null });
      expect(view.attempts()).toBe(attempts);
      // The same peer back after ICE recovered.
      await view.publish({ state: "ready", generation: "peer-1" });
      expect(view.attempts()).toBe(attempts + 1);
      await view.fail("session_not_running");
      await view.expectWait(500);
      await view.fail("session_not_running");
      await view.expectWait(1_000);

      // Replaced while ready by a fresh peer, two seconds into a wait.
      await view.fail("session_not_running");
      attempts = view.attempts();
      await view.publish({ generation: "peer-2" });
      expect(view.attempts()).toBe(attempts + 1);
      // Three waits outlast the one it cut short, which starts nothing.
      for (const ms of [500, 1_000, 2_000]) {
        await view.fail("nothing");
        await view.expectWait(ms);
      }
    });
  });

  test("a terminal whose session is gone makes no further attempt, whatever it waited for (#189)", async () => {
    await withTerminal(async (view) => {
      await view.fail("session_not_running");
      const attempts = view.attempts();
      await view.gone();
      await view.advance(60 * 60_000);
      expect(view.attempts()).toBe(attempts);
      // Nor does a connection that comes back, or a new run of the row.
      await view.publish({ state: "connecting", generation: null });
      await view.publish({ state: "ready", generation: "peer-2" });
      await view.rerender({ started_at: "2026-10-04T00:00:00Z" });
      await view.advance(60 * 60_000);
      expect(view.attempts()).toBe(attempts);
    });
  });
});
