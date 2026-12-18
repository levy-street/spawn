/**
 * The "Update installed" chip over a terminal, rendered for real with React
 * DOM in the small stand-in DOM the other component tests use (web unit tests
 * run under bun with no DOM): when it shows, that Dismiss hides it for the
 * run and only the run, and that Restart still restarts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import type { AgentNotice } from "@/lib/agent-notice";
import type { Session } from "@/lib/api";

class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  nodeValue: string | null = null;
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
  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value));
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

class FakeElement extends FakeNode {
  readonly style: Record<string, string> & { setProperty?: unknown } = {};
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
  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, "#text", this);
    node.nodeValue = text;
    return node;
  }
}

const fakeDocument = new FakeDocument();
const fakeWindow = {
  document: fakeDocument,
  HTMLIFrameElement: class {},
  addEventListener() {},
  removeEventListener() {},
};
fakeDocument.defaultView = fakeWindow;

type Modules = {
  act: typeof import("react").act;
  createElement: typeof import("react").createElement;
  createRoot: typeof import("react-dom/client").createRoot;
  chip: typeof import("./agent-update-chip");
  dismissals: typeof import("@/lib/agent-update-dismissals");
};
let m: Modules;
const GLOBALS = ["window", "document", "IS_REACT_ACT_ENVIRONMENT"];
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeAll(async () => {
  const replacements: Record<string, unknown> = {
    window: fakeWindow,
    document: fakeDocument,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const key of GLOBALS) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      value: replacements[key],
      configurable: true,
      writable: true,
    });
  }
  const react = await import("react");
  m = {
    act: react.act,
    createElement: react.createElement,
    createRoot: (await import("react-dom/client")).createRoot,
    chip: await import("./agent-update-chip"),
    dismissals: await import("@/lib/agent-update-dismissals"),
  };
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

beforeEach(() => {
  m.dismissals.resetAgentUpdateDismissalsForTests();
});

const unmounts: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
});

const SESSION = {
  id: "00000000-0000-4000-8000-000000000001",
  name: null,
  host_id: "00000000-0000-4000-8000-000000000002",
  host_name: "studio",
  cwd: "/workspace",
  status: "running",
  started_at: "2026-12-01T00:00:00Z",
  exited_at: null,
  exit_code: null,
  last_output_at: null,
  last_input_at: null,
  last_activity_at: null,
  activity_state: "active",
  activity_label: "Active",
  foreground_command: "claude",
  agent_id: null,
  agent_session_id: null,
  attention_seen_at: null,
  flag: null,
} as unknown as Session;

type Props = {
  session: Session;
  agentNotice: AgentNotice | null;
  restarting: boolean;
  onRestart: () => void;
};

/** Mount the chip; the returned `render` draws it again with new props. */
async function mount(props: Partial<Props>) {
  const container = fakeDocument.createElement("div");
  const root = m.createRoot(container as unknown as HTMLElement);
  unmounts.push(() =>
    m.act(async () => {
      root.unmount();
    }),
  );
  let current: Props = {
    session: SESSION,
    agentNotice: "update_installed",
    restarting: false,
    onRestart() {},
    ...props,
  };
  const render = async (next: Partial<Props> = {}) => {
    current = { ...current, ...next };
    await m.act(async () => {
      root.render(m.createElement(m.chip.AgentUpdateChip, current));
    });
  };
  await render();
  return { container, render };
}

function findAll(node: FakeNode, tag: string, found: FakeElement[] = []): FakeElement[] {
  if (node instanceof FakeElement && node.tagName === tag.toUpperCase()) found.push(node);
  for (const child of node.childNodes) findAll(child, tag, found);
  return found;
}

function button(container: FakeElement, label: string): FakeElement | undefined {
  return findAll(container, "button").find((b) => b.getAttribute("aria-label") === label);
}

function chip(container: FakeElement): FakeElement | null {
  return (container.firstChild as FakeElement | null) ?? null;
}

/** What React would call for a click on `element`. */
function click(element: FakeElement): void {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  const props = (element as unknown as Record<string, { onClick?: () => void }>)[key ?? ""];
  props?.onClick?.();
}

test("an agent's update shows a small chip: the words, a quiet Restart, and Dismiss", async () => {
  const { container } = await mount({});
  const shown = chip(container);
  expect(shown?.getAttribute("role")).toBe("status");
  expect(shown?.getAttribute("title")).toBe("Claude Code installed an update.");
  expect(shown?.textContent).toContain("Update installed");
  expect(shown?.textContent).toContain("Claude Code installed an update.");
  // Top right, over the terminal, not a centred bar across it.
  expect(shown?.getAttribute("class")).toContain("right-2");
  // Below the terminal's own status chip, which owns the corner itself.
  expect(shown?.getAttribute("class")).toContain("top-9");
  expect(shown?.getAttribute("class")).toContain("absolute");
  const restart = button(container, "Restart Claude Code");
  expect(restart?.textContent).toBe("Restart");
  // Not the primary button any more.
  expect(restart?.getAttribute("class")).not.toContain("bg-primary");
  expect(button(container, "Dismiss")).toBeDefined();
});

test("Restart still restarts", async () => {
  let restarts = 0;
  const { container } = await mount({ onRestart: () => restarts++ });
  click(button(container, "Restart Claude Code")!);
  expect(restarts).toBe(1);
});

test("Dismiss hides it for this run: across re-renders and the notice going off and on", async () => {
  let restarts = 0;
  const { container, render } = await mount({ onRestart: () => restarts++ });
  await m.act(async () => click(button(container, "Dismiss")!));
  expect(chip(container)).toBeNull();
  expect(restarts).toBe(0);
  await render();
  expect(chip(container)).toBeNull();
  await render({ agentNotice: null });
  await render({ agentNotice: "update_installed" });
  expect(chip(container)).toBeNull();
  // A second view of the same window in this tab hears it too.
  const other = await mount({});
  expect(chip(other.container)).toBeNull();
});

test("a new run of the session (a new started_at) shows it again", async () => {
  const { container, render } = await mount({});
  await m.act(async () => click(button(container, "Dismiss")!));
  expect(chip(container)).toBeNull();
  await render({ session: { ...SESSION, started_at: "2026-12-02T00:00:00Z" } });
  expect(chip(container)?.textContent).toContain("Update installed");
});

test("nothing at a shell, in an ended session, or for another notice", async () => {
  const shell = await mount({ session: { ...SESSION, foreground_command: "zsh" } });
  expect(chip(shell.container)).toBeNull();
  const none = await mount({ session: { ...SESSION, foreground_command: null } });
  expect(chip(none.container)).toBeNull();
  const ended = await mount({ session: { ...SESSION, status: "exited" } as Session });
  expect(chip(ended.container)).toBeNull();
  const other = await mount({ agentNotice: "codex_no_daemon_refused" });
  expect(chip(other.container)).toBeNull();
});
