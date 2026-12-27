import { AppState } from "react-native";

/** How long one load may take before the document is loaded again. Loads that
 *  took 36 to 45 s and then worked were measured on slow hosted simulators
 *  (#201): a shorter limit would throw those away and start them over. */
export const DOCUMENT_LOAD_LIMIT_MS = 50_000;
/** The wait before each further load of a row; after the last one it is spent. */
export const DOCUMENT_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000];
/** A document lost sooner than this after it loaded continues the row: one
 *  that dies as soon as it loads must not be loaded for ever. */
export const DOCUMENT_STABLE_MS = 60_000;

interface DocumentOwner {
  /** Mount a new WebView (the number is its key), which loads the inline source. */
  mount(key: number): void;
  /** Every load of the row failed. */
  spent(): void;
}

/**
 * Loads a surface's worker document again when it did not load in time,
 * reported an error or lost its process. Always in a new WebView: `reload()`
 * does not bring back a page made from inline HTML once its process is gone
 * (WebKit keeps no history entry for one, so there is nothing to reload, and
 * neither a load nor an error is reported). Only while the app is not in the
 * background; coming back without a document starts a fresh row.
 */
export class WorkerDocument {
  #state: "loading" | "loaded" | "waiting" | "spent" = "loading";
  #key = 0;
  #failures = 0;
  #loadedAt = 0;
  #left = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #owner: DocumentOwner | null = null;

  get loaded(): boolean {
    return this.#state === "loaded";
  }

  /** Whether an event came from the WebView in use: not from a replaced one,
   *  nor from one whose surface is gone (its connection may have a new owner). */
  isCurrent(key: number): boolean {
    return this.#owner !== null && key === this.#key;
  }

  /** The owner has mounted the current WebView, and it is loading. */
  begin(owner: DocumentOwner): () => void {
    this.#owner = owner;
    this.#failures = 0;
    this.#left = inBackground();
    this.#awaitLoad();
    return () => {
      this.#clearTimer();
      this.#owner = null;
    };
  }

  didLoad(): void {
    this.#clearTimer();
    this.#state = "loaded";
    this.#loadedAt = Date.now();
  }

  /** The load under way failed. */
  didFail(): void {
    if (this.#state !== "loading") return;
    this.#clearTimer();
    // Behind the app nothing is loaded; the return starts a fresh row.
    if (inBackground()) return;
    const delay = DOCUMENT_RETRY_DELAYS_MS[this.#failures++];
    if (delay === undefined) {
      this.#state = "spent";
      this.#owner?.spent();
      return;
    }
    this.#state = "waiting";
    this.#timer = setTimeout(() => this.#load(), delay);
  }

  /** The WebView lost its process, and the document with it. */
  didLose(): void {
    if (this.#state === "loaded") {
      this.#state = "loading";
      if (Date.now() - this.#loadedAt >= DOCUMENT_STABLE_MS) {
        this.#restart();
        return;
      }
    }
    this.didFail();
  }

  /** Someone asked for the connection again: a spent row starts over. */
  retry(): void {
    if (this.#state === "spent") this.#restart();
  }

  enterBackground(): void {
    this.#left = true;
    this.#clearTimer();
  }

  /** Back in front: true when there was no document, and a fresh row began. */
  enterForeground(): boolean {
    const returned = this.#left;
    this.#left = false;
    // A surface that owns no WebView has nothing to load, and its count must
    // stay at the WebView it would mount on taking over.
    if (!returned || this.loaded || !this.#owner) return false;
    this.#restart();
    return true;
  }

  #restart(): void {
    if (inBackground()) return;
    this.#failures = 0;
    this.#load();
  }

  #load(): void {
    this.#key += 1;
    this.#awaitLoad();
    this.#owner?.mount(this.#key);
  }

  #awaitLoad(): void {
    this.#clearTimer();
    this.#state = "loading";
    if (!inBackground()) this.#timer = setTimeout(() => this.didFail(), DOCUMENT_LOAD_LIMIT_MS);
  }

  #clearTimer(): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
  }
}

function inBackground(): boolean {
  return AppState.currentState === "background";
}
