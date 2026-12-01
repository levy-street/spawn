import { expect, test } from "bun:test";
import { askInFlight, holdInFlight, inFlight, watchUnsentInput } from "./in-flight";

test("a hold counts until it is released, once however often it is released", () => {
  expect(inFlight()).toBe(false);
  const first = holdInFlight();
  const second = holdInFlight();
  try {
    expect(inFlight()).toBe(true);
    first();
    first();
    expect(inFlight()).toBe(true);
  } finally {
    first();
    second();
  }
  expect(inFlight()).toBe(false);
});

test("a question is asked until it is withdrawn, and one that throws says busy", () => {
  let busy = false;
  const withdraw = askInFlight(() => busy);
  const throwing = askInFlight(() => {
    throw new Error("cannot tell");
  });
  try {
    expect(inFlight()).toBe(true);
    throwing();
    expect(inFlight()).toBe(false);
    busy = true;
    expect(inFlight()).toBe(true);
  } finally {
    withdraw();
    throwing();
  }
  expect(inFlight()).toBe(false);
});

/** Enough of a document for the watch: its capture listener, and whether a
 *  dialog other than the release prompt is open. */
function fakeDocument() {
  const listeners = new Set<(event: Event) => void>();
  const page = {
    dialogOpen: false,
    asked: [] as string[],
    addEventListener: (type: string, listener: (event: Event) => void, capture?: boolean) => {
      if (type === "input" && capture === true) listeners.add(listener);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => {
      if (type === "input") listeners.delete(listener);
    },
    querySelector: (selector: string) => {
      page.asked.push(selector);
      return page.dialogOpen ? {} : null;
    },
    /** A person typing into `target`; `isTrusted` false is the page's own. */
    type(target: unknown, isTrusted = true) {
      for (const listener of listeners) listener({ isTrusted, target } as unknown as Event);
    },
    listening: () => listeners.size,
  };
  return page;
}

function field(tagName: string, type = "", inTerminal = false) {
  return {
    tagName,
    type,
    value: "",
    isConnected: true,
    closest: (selector: string) => (selector === ".xterm" && inTerminal ? {} : null),
  };
}

test("text a person typed and has not sent, or a dialog left open, is input a reload would lose", () => {
  const doc = fakeDocument();
  const stop = watchUnsentInput(doc as unknown as Document);
  try {
    expect(inFlight()).toBe(false);
    expect(doc.asked.at(-1)).toContain(":not([data-release-prompt])");
    doc.dialogOpen = true;
    expect(inFlight()).toBe(true);
    doc.dialogOpen = false;

    const prompt = field("TEXTAREA");
    prompt.value = "rename the";
    doc.type(prompt);
    expect(inFlight()).toBe(true);
    // Sent: the field is empty again.
    prompt.value = "";
    expect(inFlight()).toBe(false);
    // Typed again, then gone with its dialog.
    prompt.value = "x";
    doc.type(prompt);
    expect(inFlight()).toBe(true);
    prompt.isConnected = false;
    expect(inFlight()).toBe(false);

    // What a terminal is typed goes to its host; a checkbox holds no text;
    // a field the page filled in itself is not a person's input.
    const helper = field("TEXTAREA", "", true);
    const checkbox = field("INPUT", "checkbox");
    const filled = field("INPUT", "text");
    for (const target of [helper, checkbox, filled]) target.value = "on";
    doc.type(helper);
    doc.type(checkbox);
    doc.type(filled, false);
    expect(inFlight()).toBe(false);
    const search = field("INPUT", "search");
    search.value = "spawnd";
    doc.type(search);
    expect(inFlight()).toBe(true);
  } finally {
    stop();
  }
  expect(doc.listening()).toBe(0);
  expect(inFlight()).toBe(false);
});
