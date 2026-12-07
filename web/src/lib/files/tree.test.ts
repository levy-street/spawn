import { describe, expect, test } from "bun:test";
import type { HostDirEntry } from "@/lib/hostControl";
import type { DirectoryListing } from "./listing";
import {
  dropKeys,
  EMPTY_SELECTION,
  moveFocus,
  reconcileSelection,
  type SelectionState,
  selectAll,
  selectOnly,
  selectRange,
  toggleKey,
} from "./selection";
import { DEFAULT_SORT } from "./sort";
import {
  contextRowKeys,
  entryRows,
  flattenTree,
  outermostItems,
  type TreeFolderState,
  type TreeRow,
} from "./tree";

function entry(path: string, isDir = false): HostDirEntry {
  const name = path.split("/").at(-1) ?? path;
  return {
    name,
    path,
    kind: isDir ? "directory" : "file",
    is_dir: isDir,
    size: isDir ? null : 1,
    modified_at: 1,
  };
}

function listing(path: string, entries: HostDirEntry[], truncated = false): DirectoryListing {
  return {
    path,
    homeDir: "/h",
    parent: null,
    entries,
    truncated,
    multiPage: truncated,
    head: "",
    changedOnHost: false,
  };
}

const folders = new Map<string, TreeFolderState>([
  [
    "/h",
    {
      listing: listing("/h", [
        entry("/h/zeta.txt"),
        entry("/h/src", true),
        entry("/h/.git", true),
        entry("/h/docs", true),
      ]),
      loading: false,
      error: null,
    },
  ],
  [
    "/h/src",
    {
      listing: listing("/h/src", [entry("/h/src/main10.rs"), entry("/h/src/main2.rs")], true),
      loading: false,
      error: null,
    },
  ],
  ["/h/docs", { listing: undefined, loading: true, error: null }],
]);

const base = {
  root: "/h",
  folder: (path: string) => folders.get(path),
  sort: DEFAULT_SORT,
  query: "",
  showHidden: false,
};

const shape = (rows: ReturnType<typeof flattenTree>["rows"]) =>
  rows.map((row) =>
    row.kind === "entry" ? `${"  ".repeat(row.depth)}${row.entry.name}` : `${row.dir}:${row.state}`,
  );

describe("the flattened tree", () => {
  test("open folders show their sorted children in place, with status rows", () => {
    const { rows, rootHidden, rootShown } = flattenTree({
      ...base,
      expanded: new Set(["/h/src", "/h/docs"]),
    });
    expect(shape(rows)).toEqual([
      "docs",
      "/h/docs:loading",
      "src",
      "  main2.rs",
      "  main10.rs",
      "/h/src:truncated",
      "zeta.txt",
    ]);
    // The count line: the root's own rows on screen, and the hidden one.
    expect(rootShown).toBe(3);
    expect(rootHidden).toBe(1);
  });

  test("the count follows the filter: shown rows at the root, hidden names that match", () => {
    const docs = flattenTree({ ...base, expanded: new Set(), query: "doc" });
    expect(docs.rootShown).toBe(1);
    expect(docs.rootHidden).toBe(0);
    const git = flattenTree({ ...base, expanded: new Set(), query: "git" });
    expect(git.rootShown).toBe(0);
    expect(git.rootHidden).toBe(1);
  });

  test("an open folder that changed on its host says so first, under its own row", () => {
    const src = folders.get("/h/src")!;
    const changed = new Map(folders);
    changed.set("/h/src", {
      ...src,
      listing: { ...src.listing!, changedOnHost: true },
    });
    const { rows } = flattenTree({
      ...base,
      folder: (path) => changed.get(path),
      expanded: new Set(["/h/src"]),
    });
    expect(shape(rows)).toEqual([
      "docs",
      "src",
      "/h/src:changed",
      "  main2.rs",
      "  main10.rs",
      "/h/src:truncated",
      "zeta.txt",
    ]);
  });

  test("closed folders hide their children", () => {
    const { rows } = flattenTree({ ...base, expanded: new Set() });
    expect(shape(rows)).toEqual(["docs", "src", "zeta.txt"]);
  });

  test("hidden folders show when asked", () => {
    const { rows } = flattenTree({ ...base, expanded: new Set(), showHidden: true });
    expect(shape(rows)).toEqual([".git", "docs", "src", "zeta.txt"]);
  });

  test("a filter keeps an open folder that holds a match, showing only the match", () => {
    const { rows } = flattenTree({ ...base, expanded: new Set(["/h/src"]), query: "main2" });
    expect(shape(rows)).toEqual(["src", "  main2.rs", "/h/src:truncated"]);
    expect(entryRows(rows).map((row) => row.entry.name)).toEqual(["src", "main2.rs"]);
  });

  test("a folder still loading is a status row, and a failed one says so", () => {
    expect(shape(flattenTree({ ...base, root: "/h/docs", expanded: new Set() }).rows)).toEqual([
      "/h/docs:loading",
    ]);
    const failed = flattenTree({
      ...base,
      root: "/x",
      folder: () => ({ listing: undefined, loading: false, error: new Error("nope") }),
      expanded: new Set(),
    });
    expect(shape(failed.rows)).toEqual(["/x:error"]);
  });

  test("a folder cannot contain itself", () => {
    const loop = new Map<string, TreeFolderState>([
      ["/l", { listing: listing("/l", [entry("/l", true)]), loading: false, error: null }],
    ]);
    const { rows } = flattenTree({
      ...base,
      root: "/l",
      folder: (path) => loop.get(path),
      expanded: new Set(["/l"]),
    });
    expect(shape(rows)).toEqual(["l"]);
  });
});

describe("what a delete removes", () => {
  const within = (path: string, folder: string) => path.startsWith(`${folder}/`);

  test("an item inside a folder that is also going is not asked for twice", () => {
    const items = [
      { path: "/h/src", isDir: true },
      { path: "/h/src/main.rs", isDir: false },
      { path: "/h/src/lib", isDir: true },
      { path: "/h/src/lib/mod.rs", isDir: false },
      { path: "/h/srcx.txt", isDir: false },
      { path: "/h/zeta.txt", isDir: false },
    ];
    expect(outermostItems(items, within).map((item) => item.path)).toEqual([
      "/h/src",
      "/h/srcx.txt",
      "/h/zeta.txt",
    ]);
  });

  test("siblings all stay", () => {
    const items = [
      { path: "/h/a", isDir: true },
      { path: "/h/b", isDir: false },
    ];
    expect(outermostItems(items, within)).toEqual(items);
  });
});

describe("a filter's context rows", () => {
  // A folder shown only because something inside it matches: deleting it
  // would take everything the filter is hiding, so nothing picks it up in bulk.
  const tree = new Map<string, TreeFolderState>([
    [
      "/h",
      {
        listing: listing("/h", [
          entry("/h/lib", true),
          entry("/h/src", true),
          entry("/h/test-notes.md"),
          entry("/h/zeta.txt"),
        ]),
        loading: false,
        error: null,
      },
    ],
    [
      "/h/src",
      {
        listing: listing("/h/src", [
          entry("/h/src/main.rs"),
          entry("/h/src/lib.rs"),
          entry("/h/src/test_io.rs"),
          entry("/h/src/test_util.rs"),
        ]),
        loading: false,
        error: null,
      },
    ],
    [
      "/h/lib",
      {
        listing: listing("/h/lib", [entry("/h/lib/test_a.rs"), entry("/h/lib/core.rs")]),
        loading: false,
        error: null,
      },
    ],
  ]);
  const filtered = (expanded: string[]) =>
    flattenTree({
      ...base,
      folder: (path: string) => tree.get(path),
      expanded: new Set(expanded),
      query: "test",
    }).rows;
  const within = (path: string, folder: string) => path.startsWith(`${folder}/`);
  /** What Delete would ask the host to remove for this selection. */
  const deleted = (rows: TreeRow[], state: SelectionState) => {
    const byPath = new Map(entryRows(rows).map((row) => [row.entry.path, row]));
    return outermostItems(
      [...state.selected].map((path) => ({ path, isDir: byPath.get(path)?.entry.is_dir === true })),
      within,
    ).map((item) => item.path);
  };

  test("an open folder kept only for its matches is a context row; one that matches is not", () => {
    const rows = filtered(["/h/src"]);
    expect(shape(rows)).toEqual(["src", "  test_io.rs", "  test_util.rs", "test-notes.md"]);
    expect([...contextRowKeys(rows)]).toEqual(["/h/src"]);
    expect(
      contextRowKeys(
        flattenTree({ ...base, folder: (p) => tree.get(p), expanded: new Set(["/h/src"]) }).rows,
      ).size,
    ).toBe(0);
  });

  test("filter, select all, Delete: only the matches go, never the folder around them", () => {
    const rows = filtered(["/h/src"]);
    const order = entryRows(rows).map((row) => row.entry.path);
    const all = selectAll(order, EMPTY_SELECTION, contextRowKeys(rows));
    expect(deleted(rows, all)).toEqual([
      "/h/src/test_io.rs",
      "/h/src/test_util.rs",
      "/h/test-notes.md",
    ]);
  });

  test("a Shift range across a context row leaves it out, by click and by keyboard", () => {
    const rows = filtered(["/h/lib", "/h/src"]);
    const order = entryRows(rows).map((row) => row.entry.path);
    expect(order).toEqual([
      "/h/lib",
      "/h/lib/test_a.rs",
      "/h/src",
      "/h/src/test_io.rs",
      "/h/src/test_util.rs",
      "/h/test-notes.md",
    ]);
    const skip = contextRowKeys(rows);
    const start = selectOnly("/h/lib/test_a.rs");
    const clicked = selectRange(order, start, "/h/test-notes.md", { skip });
    expect([...clicked.selected]).toEqual([
      "/h/lib/test_a.rs",
      "/h/src/test_io.rs",
      "/h/src/test_util.rs",
      "/h/test-notes.md",
    ]);
    // Shift+Down onto the context row: the focus goes there, the selection does not.
    const stepped = moveFocus(order, start, "next", "extend", skip);
    expect(stepped.focus).toBe("/h/src");
    expect([...stepped.selected]).toEqual(["/h/lib/test_a.rs"]);
  });

  /** What the browser does when the filter changes (FileBrowser.tsx): rows
   *  gone leave the selection, and so do the new context rows. */
  const filterTo = (rows: TreeRow[], state: SelectionState) => {
    const order = entryRows(rows).map((row) => row.entry.path);
    return dropKeys(order, reconcileSelection(order, state), contextRowKeys(rows));
  };

  test("selected before the filter, then filtered: only the matches go", () => {
    const unfiltered = flattenTree({
      ...base,
      folder: (path: string) => tree.get(path),
      expanded: new Set(["/h/src"]),
    }).rows;
    const order = entryRows(unfiltered).map((row) => row.entry.path);
    const all = selectAll(order, EMPTY_SELECTION, contextRowKeys(unfiltered));
    expect(all.selected.has("/h/src")).toBe(true);

    const rows = filtered(["/h/src"]);
    const after = filterTo(rows, all);
    expect(deleted(rows, after)).toEqual([
      "/h/src/test_io.rs",
      "/h/src/test_util.rs",
      "/h/test-notes.md",
    ]);
    // A range anchored on the folder that leaves: the anchor moves to a row
    // still picked, and the keyboard stays where it was.
    const ranged = selectRange(order, selectOnly("/h/src"), "/h/test-notes.md");
    expect(ranged.anchor).toBe("/h/src");
    const moved = filterTo(rows, ranged);
    expect(moved.selected.has("/h/src")).toBe(false);
    expect(moved.anchor).toBe("/h/src/test_io.rs");
    expect(moved.focus).toBe("/h/test-notes.md");
  });

  test("a folder that matched the filter, then stops matching as it narrows, leaves the selection", () => {
    const narrowing = new Map<string, TreeFolderState>([
      [
        "/h",
        {
          listing: listing("/h", [entry("/h/tests", true)]),
          loading: false,
          error: null,
        },
      ],
      [
        "/h/tests",
        {
          listing: listing("/h/tests", [entry("/h/tests/test_a.rs"), entry("/h/tests/helpers.rs")]),
          loading: false,
          error: null,
        },
      ],
    ]);
    const at = (query: string) =>
      flattenTree({
        ...base,
        folder: (path: string) => narrowing.get(path),
        expanded: new Set(["/h/tests"]),
        query,
      }).rows;
    const wide = at("tes");
    expect(contextRowKeys(wide).size).toBe(0);
    const order = entryRows(wide).map((row) => row.entry.path);
    const all = selectAll(order, EMPTY_SELECTION, contextRowKeys(wide));
    expect([...all.selected]).toEqual(["/h/tests", "/h/tests/test_a.rs"]);

    const narrow = at("test_");
    expect([...contextRowKeys(narrow)]).toEqual(["/h/tests"]);
    expect(deleted(narrow, filterTo(narrow, all))).toEqual(["/h/tests/test_a.rs"]);
  });

  test("picked on purpose, a context row is selected like any other", () => {
    const rows = filtered(["/h/src"]);
    expect([...toggleKey(EMPTY_SELECTION, "/h/src").selected]).toEqual(["/h/src"]);
    expect(deleted(rows, selectOnly("/h/src"))).toEqual(["/h/src"]);
  });
});
