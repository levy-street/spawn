/**
 * What a terminal that has drawn nothing yet says about its host's
 * connection, and what one that has drawn output says while its channel is
 * down, rendered for real with React DOM. Web unit tests run under bun
 * with no DOM, so a small one is put in place below: enough of Node, Element,
 * Text and Document for React DOM to mount and update the overlay, and to
 * read back the words a person sees.
 */
import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import type { ComponentProps } from "react";
import { CANNOT_OPEN_MESSAGE, REBUILDING_MESSAGE } from "@/lib/channel-watch";
import { HOST_FULL_MESSAGE } from "@/lib/hostControl";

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
  overlay: typeof import("./ConnectingOverlay");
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
    overlay: await import("./ConnectingOverlay"),
  };
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const unmounts: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  jest.useRealTimers();
});

type OverlayProps = ComponentProps<typeof import("./ConnectingOverlay").ConnectingOverlay>;

/** Mount the overlay, then let it enter (and, with `slowMs`, go slow). */
async function overlay(props: Partial<OverlayProps>, slowMs = 0) {
  jest.useFakeTimers();
  const container = fakeDocument.createElement("div");
  const root = m.createRoot(container as unknown as HTMLElement);
  unmounts.push(() =>
    m.act(async () => {
      root.unmount();
    }),
  );
  await m.act(async () => {
    root.render(
      m.createElement(m.overlay.ConnectingOverlay, {
        socketState: "connecting",
        v3: true,
        dcOpen: false,
        painted: false,
        hostName: "the host",
        ...props,
      }),
    );
  });
  await m.act(async () => {
    jest.advanceTimersByTime(300 + slowMs);
  });
  return container;
}

function find(node: FakeNode, tag: string): FakeElement | null {
  if (node instanceof FakeElement && node.tagName === tag.toUpperCase()) return node;
  for (const child of node.childNodes) {
    const found = find(child, tag);
    if (found) return found;
  }
  return null;
}

/** The overlay's own outermost element. */
function card(container: FakeElement): FakeElement | null {
  return (container.firstChild as FakeElement | null) ?? null;
}

/** What React would call for a click on `element`. */
function click(element: FakeElement): void {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"));
  const props = (element as unknown as Record<string, { onClick?: () => void }>)[key ?? ""];
  props?.onClick?.();
}

test("three replacements that did not work: the sentence and Retry, in place of 'making a new one'", async () => {
  let retried = 0;
  const shown = await overlay({
    rebuilding: true,
    cannotOpen: true,
    onRetry: () => retried++,
  });
  expect(shown.textContent).toContain(CANNOT_OPEN_MESSAGE);
  expect(shown.textContent).not.toContain(REBUILDING_MESSAGE);
  const retry = find(shown, "button");
  expect(retry?.textContent).toBe("Retry");
  expect(retry?.getAttribute("aria-label")).toBe("Retry connection to the host");
  // The card with a control in it is not hidden from assistive technology.
  expect(card(shown)?.getAttribute("data-testid")).toBe("terminal-connecting");
  expect(card(shown)?.getAttribute("aria-hidden")).toBeNull();
  click(retry!);
  expect(retried).toBe(1);
});

test("in place of 'taking longer than usual', on a ready connection and on one still coming up", async () => {
  const opening = await overlay(
    { sharedConnectionReady: true, cannotOpen: true, onRetry() {} },
    8_000,
  );
  expect(opening.textContent).toContain(CANNOT_OPEN_MESSAGE);
  expect(opening.textContent).not.toContain("taking longer than usual");
  expect(find(opening, "button")?.textContent).toBe("Retry");

  const reaching = await overlay({ cannotOpen: true, onRetry() {} }, 8_000);
  expect(reaching.textContent).toContain(CANNOT_OPEN_MESSAGE);
  expect(reaching.textContent).not.toContain("taking longer than usual");
});

test("without it, the texts are as before and there is no Retry", async () => {
  const rebuilding = await overlay({ rebuilding: true, onRetry() {} });
  expect(rebuilding.textContent).toContain(REBUILDING_MESSAGE);
  expect(find(rebuilding, "button")).toBeNull();
  expect(card(rebuilding)?.getAttribute("aria-hidden")).toBe("true");

  const opening = await overlay({ sharedConnectionReady: true, onRetry() {} }, 8_000);
  expect(opening.textContent).toContain("Opening terminal is taking longer than usual.");
  expect(find(opening, "button")).toBeNull();

  const reaching = await overlay({ onRetry() {} }, 8_000);
  expect(reaching.textContent).toContain("This is taking longer than usual");
});

test("a host's own answer still comes first: offline, or a session it does not run", async () => {
  const offline = await overlay({ hostOffline: true, cannotOpen: true, onRetry() {} });
  expect(offline.textContent).toContain("the host is offline");
  expect(offline.textContent).not.toContain(CANNOT_OPEN_MESSAGE);

  const notRunning = await overlay({
    cannotOpen: true,
    onRetry() {},
    notRunningNotice: "This window's session is not running on its host.",
  });
  expect(notRunning.textContent).toContain("This window's session is not running on its host.");
  expect(find(notRunning, "button")).toBeNull();
});

test("a host with no room says so, never as a blocked or refused connection", async () => {
  const full = await overlay({ noRoom: true, onRetry() {} }, 8_000);
  expect(card(full)?.getAttribute("data-stage")).toBe("no-room");
  expect(full.textContent).toContain(HOST_FULL_MESSAGE);
  expect(full.textContent).not.toContain("Connection blocked");
  expect(full.textContent).not.toContain("taking longer than usual");
  // It is the host's answer: it comes before the count of replacements.
  const both = await overlay({ noRoom: true, cannotOpen: true, onRetry() {} });
  expect(both.textContent).toContain(HOST_FULL_MESSAGE);
  expect(both.textContent).not.toContain(CANNOT_OPEN_MESSAGE);
});

describe("the banner over a terminal that has drawn output (#190)", () => {
  const NOT_RUNNING = "This session is no longer running on the host.";
  const PAUSED = "Connection paused. Your terminal output is still available to copy.";

  async function banner(notRunningNotice: string | null) {
    const container = fakeDocument.createElement("div");
    const root = m.createRoot(container as unknown as HTMLElement);
    unmounts.push(() =>
      m.act(async () => {
        root.unmount();
      }),
    );
    await m.act(async () => {
      root.render(m.createElement(m.overlay.ReconnectBanner, { notRunningNotice }));
    });
    return card(container);
  }

  test("with the host's answer that it does not run the session, says that and not 'Connection paused'", async () => {
    const shown = await banner(NOT_RUNNING);
    expect(shown?.textContent).toBe(`${NOT_RUNNING} ${m.overlay.RESTART_HINT}`);
    expect(shown?.textContent).not.toContain("Connection paused");
    // The output under it is still there to select and copy.
    expect(shown?.getAttribute("class")).toContain("pointer-events-none");
  });

  test("without it, a dropped connection says 'Connection paused' as before", async () => {
    const shown = await banner(null);
    expect(shown?.textContent).toBe(PAUSED);
    expect(shown?.getAttribute("data-testid")).toBe("terminal-reconnect-banner");
    expect(shown?.getAttribute("class")).toContain("pointer-events-none");
  });

  test("the overlay is not where a terminal with output says it", async () => {
    // A painted terminal's overlay steps aside, so the banner is the place.
    const shown = await overlay({ painted: true, notRunningNotice: NOT_RUNNING });
    expect(card(shown)).toBeNull();
  });
});
