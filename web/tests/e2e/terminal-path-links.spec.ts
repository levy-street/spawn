import { expect, type Page, test } from "@playwright/test";
import {
  fileEntry,
  fileListing,
  HOST_ID,
  host,
  mockApp,
  pinKeyboard,
  SESSION_ID,
  session,
  workspace,
} from "./app-mocks";
import { handleSessionRtcSignal, installSessionRtcMock } from "./session-rtc-mock";

/*
 * Paths a program printed in a terminal open on the session's host: a file in
 * the viewer over the terminal, a folder in the host's Files page. Only paths
 * the host confirms (fs.stat) are links, only a Ctrl+click (⌘ on an Apple
 * keyboard) with nothing selected opens one, and a host path never goes into
 * a URL the browser requests.
 */

const HOME = "/home/user";
const PROJECT = `${HOME}/project`;
const NOTES = `${PROJECT}/notes.md`;
const SRC = `${PROJECT}/src`;
const MAIN = `${SRC}/main.ts`;
const GONE = `${PROJECT}/gone.md`;

/** What the host has; anything else answers not_found. */
const HOST_FILES: Record<string, "file" | "directory"> = {
  [NOTES]: "file",
  [SRC]: "directory",
  [MAIN]: "file",
};

// The same file is printed three times (twice absolute, once relative to the
// session's folder) so hovering them all must still ask the host once.
const HISTORY = [
  `$ cat ${NOTES}`,
  "# Notes",
  `edited ${NOTES}`,
  `folder ${SRC}`,
  `missing ${GONE}`,
  "see ./notes.md and src/main.ts:12",
  "$ ",
].join("\r\n");

const linuxHost = { ...host, name: "Workstation", os: "linux", home_dir: HOME };

async function openSession(page: Page) {
  await pinKeyboard(page, "pc");
  const stats: string[] = [];
  const requests: string[] = [];
  page.on("request", (request) => {
    requests.push(request.url());
  });
  const messages: Array<string | Buffer> = [];
  await installSessionRtcMock(page, messages, { history: HISTORY, autoSnapshot: true });
  await mockApp(page, {
    hosts: [linuxHost],
    sessions: [session({ host_name: linuxHost.name, cwd: PROJECT })],
    workspaces: [
      workspace({
        layout: { version: 3, tiles: [{ session_id: SESSION_ID, x: 0, y: 0, w: 24, h: 24 }] },
      }),
    ],
    fileStat: (_hostId, path) => {
      stats.push(path);
      const kind = HOST_FILES[path];
      if (!kind) throw new Error("host_error:not_found");
      return {
        path,
        name: path.split("/").at(-1) ?? path,
        kind,
        size: kind === "file" ? 7 : null,
        modified_at: 1_700_000_000,
      };
    },
    fileRead: () => "# Notes",
    files: (_hostId, path) =>
      fileListing({
        path: path ?? SRC,
        home_dir: HOME,
        parent: PROJECT,
        entries: [fileEntry({ name: "main.ts", path: MAIN, is_dir: false, size: 7 })],
      }),
  });
  await page.routeWebSocket(/\/ws\/browser/, async (ws) => {
    ws.onMessage((message) => handleSessionRtcSignal(ws, message));
    ws.send(
      JSON.stringify({
        type: "rtc.config",
        enabled: true,
        ice_servers: [],
        binding_nonce_required: true,
      }),
    );
    ws.send(JSON.stringify({ type: "session.status", status: "running" }));
  });
  await page.goto(`/sessions/${SESSION_ID}`);
  const terminal = page.getByLabel("Session terminal");
  await expect(terminal).toHaveAttribute("aria-busy", "false");
  await expect(rows(page)).toContainText("src/main.ts:12");
  return { stats, requests };
}

function rows(page: Page) {
  return page.getByTestId("terminal-live-host").locator(".xterm-rows");
}

/** The xterm element, whose title carries the open hint while a link is hovered. */
function xtermElement(page: Page) {
  return page.getByTestId("terminal-live-host").locator(".xterm").first();
}

/**
 * Screen coordinates of character `at` of the `nth` printed `text` in the
 * live terminal's rows, measured from the DOM renderer's own text.
 */
async function pointAt(page: Page, text: string, { at = 2, nth = 0 } = {}) {
  const point = await rows(page).evaluate(
    (rowsEl, { text, at, nth }) => {
      let seen = 0;
      for (const row of Array.from(rowsEl.children)) {
        const content = row.textContent ?? "";
        let index = content.indexOf(text);
        while (index >= 0) {
          if (seen === nth) {
            let offset = index + at;
            const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const length = node.textContent?.length ?? 0;
              if (offset < length) {
                const range = document.createRange();
                range.setStart(node, offset);
                range.setEnd(node, offset + 1);
                const rect = range.getBoundingClientRect();
                return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
              }
              offset -= length;
            }
            return null;
          }
          seen++;
          index = content.indexOf(text, index + 1);
        }
      }
      return null;
    },
    { text, at, nth },
  );
  if (!point) throw new Error(`"${text}" (#${nth}) is not on screen`);
  return point;
}

/**
 * Moves onto an empty part of the terminal, off every printed path, so the
 * next hover starts fresh. (Leaving the terminal altogether is not enough:
 * xterm remembers the last cell, and coming back to that same cell is not a
 * new hover.)
 */
async function moveAway(page: Page) {
  const box = await xtermElement(page).boundingBox();
  if (!box) throw new Error("terminal is not visible");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 8);
  await expect(xtermElement(page)).not.toHaveAttribute("title", /click to open/);
}

/** Hovers a printed path and waits until the host-confirmed link shows its hint. */
async function hoverLink(page: Page, text: string, options: { at?: number; nth?: number } = {}) {
  const point = await pointAt(page, text, options);
  await page.mouse.move(point.x, point.y);
  await expect(xtermElement(page)).toHaveAttribute("title", "Ctrl+click to open");
  return point;
}

async function ctrlClick(page: Page, point: { x: number; y: number }) {
  await page.keyboard.down("Control");
  await page.mouse.click(point.x, point.y);
  await page.keyboard.up("Control");
}

/** No host path in any URL the page asked for, raw or encoded. */
function expectNoPathInRequests(requests: string[]) {
  expect(requests.length).toBeGreaterThan(0);
  for (const url of requests) {
    const decoded = decodeURIComponent(url);
    for (const fragment of [HOME, "notes.md", "gone.md", "main.ts", "/project/src"]) {
      expect(decoded, url).not.toContain(fragment);
    }
  }
}

/** Nothing opened: no viewer, and still on the session page. */
async function expectNothingOpened(page: Page) {
  // An open is asynchronous (it reads the cached stat first); give it the
  // chance to happen before saying it did not.
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe(`/sessions/${SESSION_ID}`);
}

test("Ctrl+click on a printed file opens it in the viewer over the terminal", async ({ page }) => {
  const { requests } = await openSession(page);
  const before = page.url();

  const point = await hoverLink(page, NOTES);
  await ctrlClick(page, point);

  const viewer = page.getByRole("dialog", { name: "notes.md" });
  await expect(viewer).toBeVisible();
  await expect(viewer.getByRole("heading", { name: "Notes", level: 1 })).toBeVisible();
  await expect(viewer.getByText(NOTES)).toBeVisible();
  expect(page.url()).toBe(before);
  // The terminal is still underneath.
  await expect(page.getByLabel("Session terminal")).toBeAttached();

  await viewer.getByRole("button", { name: "Close" }).click();
  await expect(viewer).toBeHidden();
  expect(page.url()).toBe(before);
  expectNoPathInRequests(requests);
});

test("Ctrl+click on a printed folder opens the host's Files page, and back returns", async ({
  page,
}) => {
  const { requests } = await openSession(page);

  const point = await hoverLink(page, SRC);
  await ctrlClick(page, point);

  await expect(page).toHaveURL(new RegExp(`/hosts/${HOST_ID}/files$`));
  const url = page.url();
  for (const fragment of ["home", "user", "project", "src"]) {
    expect(url).not.toContain(fragment);
  }
  await expect(page.getByText("main.ts", { exact: true }).first()).toBeVisible();

  await page.getByRole("link", { name: "Back to session" }).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${SESSION_ID}$`));
  await expect(rows(page)).toContainText("src/main.ts:12");
  expectNoPathInRequests(requests);
});

test("a plain click, a right-click and a drag-select never open a path", async ({ page }) => {
  const { requests } = await openSession(page);

  // Plain click: the link is there (hint shown), but no modifier.
  let point = await hoverLink(page, NOTES);
  await page.mouse.click(point.x, point.y);
  await expectNothingOpened(page);

  // Right-click, even with Ctrl held.
  await moveAway(page);
  point = await hoverLink(page, NOTES);
  await page.keyboard.down("Control");
  await page.mouse.click(point.x, point.y, { button: "right" });
  await page.keyboard.up("Control");
  await page.keyboard.press("Escape");
  await expectNothingOpened(page);

  // A drag that selects across the path ends on the link, Ctrl held: still a selection.
  await moveAway(page);
  const from = await hoverLink(page, NOTES, { at: 1 });
  const to = await pointAt(page, NOTES, { at: NOTES.length - 2 });
  await page.keyboard.down("Control");
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up("Control");
  // The drag did select (xterm paints its selection in its own layer).
  await expect(
    page.getByTestId("terminal-live-host").locator(".xterm-selection div").first(),
  ).toBeVisible();
  expect(from).toBeTruthy();
  await expectNothingOpened(page);
  expectNoPathInRequests(requests);
});

test("a path the host does not have is not a link", async ({ page }) => {
  const { stats, requests } = await openSession(page);
  // The first hover on a fresh page opens the host's file channel; on a
  // loaded runner that can outlast the wait, and the answer is then "cannot
  // tell" with nothing sent. Settle the channel on a real path first.
  await hoverLink(page, NOTES);
  await expect.poll(() => stats).toContain(NOTES);

  const point = await pointAt(page, GONE);
  await page.mouse.move(point.x, point.y);
  // The host was asked, and said not_found.
  await expect.poll(() => stats).toContain(GONE);
  await page.waitForTimeout(300);
  await expect(xtermElement(page)).not.toHaveAttribute("title", /click to open/);
  await ctrlClick(page, point);
  await expectNothingOpened(page);

  // A real one on the same screen still is, so the check above was not vacuous.
  const notes = await hoverLink(page, NOTES);
  expect(notes).toBeTruthy();
  expectNoPathInRequests(requests);
});

test("hovering paths over and over asks the host once per path", async ({ page }) => {
  const { stats, requests } = await openSession(page);

  for (let pass = 0; pass < 3; pass++) {
    await hoverLink(page, NOTES, { nth: 0 });
    await hoverLink(page, NOTES, { nth: 1 });
    await hoverLink(page, SRC);
    // `./notes.md` is the same file, spelled relative to the session's folder.
    await hoverLink(page, "./notes.md");
    await hoverLink(page, "src/main.ts:12", { nth: 0 });
    const gone = await pointAt(page, GONE);
    await page.mouse.move(gone.x, gone.y);
    await expect.poll(() => stats).toContain(GONE);
    await moveAway(page);
  }

  const counts = Object.fromEntries(
    [...new Set(stats)].map((path) => [path, stats.filter((p) => p === path).length]),
  );
  expect(counts).toEqual({ [NOTES]: 1, [SRC]: 1, [MAIN]: 1, [GONE]: 1 });
  expectNoPathInRequests(requests);
});
