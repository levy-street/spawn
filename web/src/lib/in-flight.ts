/**
 * What a reload of this page would lose, as far as the page knows.
 *
 * A page well behind the release reloads itself when nobody is looking
 * (`lib/quiet-reload.ts`), and only while nothing here says it is busy: a
 * transfer of its own under way (an upload or download through a terminal or
 * a host tool, a preview stream), an agent launch waiting to be typed, a
 * request that changes something still unanswered, an open dialog, or text a
 * person typed into a field and has not sent.
 *
 * Code that runs a transfer holds the count for as long as it runs
 * (`holdInFlight`, released in a `finally`). Code that already keeps its own
 * account of what is under way answers a question instead (`askInFlight`).
 * A question that throws counts as busy: when in doubt, nothing reloads.
 */

let held = 0;
const questions = new Map<object, () => boolean>();

/** Count one thing under way until the returned release is called. Calling
 *  the release again does nothing. */
export function holdInFlight(): () => void {
  held += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held -= 1;
  };
}

/** Ask `question` whenever the page wants to know whether something is under
 *  way, until the returned function is called. */
export function askInFlight(question: () => boolean): () => void {
  const token = {};
  questions.set(token, question);
  return () => {
    questions.delete(token);
  };
}

/** Whether anything this page knows of would be lost by a reload now. */
export function inFlight(): boolean {
  if (held > 0) return true;
  for (const question of questions.values()) {
    try {
      if (question()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

// A dialog open on the page, other than the release prompt itself: it may
// hold input, and a person left it open.
const OPEN_DIALOG =
  '[role="dialog"]:not([data-release-prompt]), [role="alertdialog"]:not([data-release-prompt])';
const TEXT_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "email",
  "url",
  "tel",
  "password",
  "number",
]);

type TypedField = { readonly value: string; readonly isConnected: boolean };

/** A text field a person can type into, outside a terminal: what is typed
 *  into a terminal goes to its host as it is typed, and is not the page's to
 *  lose. */
function textField(target: EventTarget | null): TypedField | null {
  const field = target as Partial<HTMLInputElement> | null;
  if (!field || typeof field.value !== "string" || typeof field.closest !== "function") return null;
  const typeable =
    field.tagName === "TEXTAREA" ||
    (field.tagName === "INPUT" && TEXT_INPUT_TYPES.has(String(field.type ?? "").toLowerCase()));
  if (!typeable || field.closest(".xterm")) return null;
  return field as TypedField;
}

/**
 * Input this page holds that no transfer counts: any dialog open on it other
 * than the release prompt, and text a person typed into a field that still
 * holds it (a field emptied by sending it, or gone with its dialog, holds
 * nothing). Returns the function that stops watching.
 */
export function watchUnsentInput(doc: Document): () => void {
  const typed = new Set<TypedField>();
  const onInput = (event: Event) => {
    if (!event.isTrusted) return;
    const field = textField(event.target);
    if (field) typed.add(field);
  };
  doc.addEventListener("input", onInput, true);
  const stopAsking = askInFlight(() => {
    if (doc.querySelector(OPEN_DIALOG)) return true;
    for (const field of typed) {
      if (field.isConnected && field.value !== "") return true;
      typed.delete(field);
    }
    return false;
  });
  return () => {
    doc.removeEventListener("input", onInput, true);
    stopAsking();
    typed.clear();
  };
}
