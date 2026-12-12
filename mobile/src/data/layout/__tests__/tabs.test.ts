import {
  addTab,
  canAddTab,
  canMovePaneToTab,
  getActiveTab,
  MAX_TABS,
  movePaneToTab,
  removeTab,
  renameTab,
  reorderTab,
  TAB_LIMIT_MESSAGE,
  tabDisplayName,
  tabRenameChanges,
  tabRenameDraft,
} from "@/data/layout/tabs";
import type { Tile, WorkspaceLayoutV3 } from "@/data/types/layout";
import { makeSession } from "../../../../tests/factories";

function withTabs(count: number): WorkspaceLayoutV3 {
  return {
    version: 3,
    active_tab: "tab-0",
    tabs: Array.from({ length: count }, (_, index) => ({
      id: `tab-${index}`,
      name: `Tab ${index}`,
      host_id: null,
      cwd: null,
      layout: { version: 3, tiles: [] },
    })),
  };
}

function layout(): WorkspaceLayoutV3 {
  return {
    version: 3,
    active_tab: "one",
    tabs: [
      {
        id: "one",
        name: "One",
        host_id: null,
        cwd: null,
        layout: {
          version: 3,
          tiles: [
            {
              session_id: "files-1",
              x: 0,
              y: 0,
              w: 24,
              h: 24,
              extension: "retained",
              widget: { kind: "files", host_id: "host-1", path: "/work" },
            },
          ],
        },
      },
      { id: "two", name: "Two", host_id: null, cwd: null, layout: { version: 3, tiles: [] } },
    ],
  };
}

describe("tab algebra", () => {
  it("adds, activates, names, renames, and reorders immutably", () => {
    const original = layout();
    const added = addTab(original, "three");

    expect(added?.active_tab).toBe("three");
    expect(added?.tabs[2]?.name).toBe("Tab 3");
    const renamed = renameTab(added as WorkspaceLayoutV3, "three", "  Build  ");
    expect(reorderTab(renamed, "three", 0).tabs.map((tab) => tab.id)).toEqual([
      "three",
      "one",
      "two",
    ]);
    expect(original.tabs).toHaveLength(2);
  });

  it("enforces the tab ceiling and unique IDs", () => {
    const full = withTabs(MAX_TABS);

    expect(canAddTab(full)).toBe(false);
    expect(addTab(full, "one-too-many")).toBeNull();
    expect(addTab(layout(), "one")).toBeNull();
  });

  it("takes a ninth tab and stops at sixty-four, saying so", () => {
    const ninth = addTab(withTabs(8), "ninth");
    expect(ninth?.tabs).toHaveLength(9);
    expect(ninth?.active_tab).toBe("ninth");

    const sixtyFourth = addTab(withTabs(63), "sixty-fourth");
    expect(sixtyFourth?.tabs).toHaveLength(64);
    expect(canAddTab(sixtyFourth as WorkspaceLayoutV3)).toBe(false);
    expect(addTab(sixtyFourth as WorkspaceLayoutV3, "sixty-fifth")).toBeNull();
    expect(MAX_TABS).toBe(64);
    expect(TAB_LIMIT_MESSAGE).toBe("A workspace can have up to 64 tabs");
  });

  it("does not remove the final tab and chooses the previous survivor when active", () => {
    const source = { ...layout(), active_tab: "two" };
    const removed = removeTab(source, "two");

    expect(removed?.active_tab).toBe("one");
    expect(removeTab(removed as WorkspaceLayoutV3, "one")).toBeNull();
    expect(getActiveTab({ ...layout(), active_tab: "missing" }).id).toBe("one");
  });

  it("moves a pane while preserving payload and replacing only its geometry", () => {
    const original = layout();

    expect(canMovePaneToTab(original, "files-1", "two")).toBe(true);
    const moved = movePaneToTab(original, "files-1", "two");
    const tile = moved?.tabs[1]?.layout.tiles[0];
    expect(moved?.tabs[0]?.layout.tiles).toEqual([]);
    expect(tile).toMatchObject({
      session_id: "files-1",
      extension: "retained",
      widget: { kind: "files", host_id: "host-1", path: "/work" },
      x: 0,
      y: 0,
      w: 24,
      h: 24,
    });
    expect(original.tabs[0]?.layout.tiles).toHaveLength(1);
  });
});

describe("tabDisplayName", () => {
  const sessions = new Map(
    ["a", "b", "c"].map((id) => [
      id,
      makeSession({ id, name: `Window ${id}`, host_name: "Mac", foreground_command: "zsh" }),
    ]),
  );
  const tile = (session_id: string, x: number, y: number, extra: Partial<Tile> = {}): Tile => ({
    session_id,
    x,
    y,
    w: 12,
    h: 12,
    ...extra,
  });
  const tab = (name: string, tiles: Tile[]) => ({ name, layout: { version: 3 as const, tiles } });

  it("keeps a name someone gave", () => {
    expect(tabDisplayName(tab("Backend", [tile("a", 0, 0)]), sessions)).toBe("Backend");
  });

  it("keeps Tab N for a tab with no windows", () => {
    expect(tabDisplayName(tab("Tab 2", []), sessions)).toBe("Tab 2");
    expect(tabDisplayName(tab("Tab 2", [tile("gone", 0, 0)]), sessions)).toBe("Tab 2");
  });

  it("names an unnamed tab after its window", () => {
    expect(tabDisplayName(tab(" Tab 1 ", [tile("a", 0, 0)]), sessions)).toBe("Window a");
  });

  it("names it after the first window in reading order and counts the rest", () => {
    const tiles = [tile("c", 12, 12), tile("b", 12, 0), tile("a", 0, 0)];
    expect(tabDisplayName(tab("Tab 3", tiles), sessions)).toBe("Window a + 2");
  });

  it("leaves files widgets and missing sessions out", () => {
    const files = tile("files-1", 0, 0, {
      widget: { kind: "files", host_id: "host-1", path: "/work" },
    });
    const tiles = [files, tile("gone", 6, 0), tile("b", 12, 0), tile("c", 12, 12)];
    expect(tabDisplayName(tab("Tab 4", tiles), sessions)).toBe("Window b + 1");
    expect(tabDisplayName(tab("Tab 4", [files]), sessions)).toBe("Tab 4");
  });

  it("is only a label: the rename field starts with the stored name", () => {
    expect(tabRenameDraft(tab("Tab 1", [tile("a", 0, 0)]))).toBe("");
    expect(tabRenameDraft(tab("Backend", [tile("a", 0, 0)]))).toBe("Backend");
    const unnamed = tab("Tab 1", [tile("a", 0, 0)]);
    expect(tabRenameChanges(unnamed, "Tab 1")).toBe(false);
    expect(tabRenameChanges(unnamed, "  ")).toBe(false);
    expect(tabRenameChanges(unnamed, "Frontend")).toBe(true);
    // Typed on purpose, a window's title is a name like any other.
    expect(tabRenameChanges(unnamed, "Window a")).toBe(true);
  });

  it("a field left alone saves nothing while the label changes", () => {
    const named = new Map(sessions);
    const unnamed = tab("Tab 1", [tile("a", 0, 0)]);
    const draft = tabRenameDraft(unnamed);
    expect(tabDisplayName(unnamed, named)).toBe("Window a");
    // While the field is open, the window is renamed and the label follows.
    named.set("a", makeSession({ id: "a", name: "Renamed", host_name: "Mac" }));
    expect(tabDisplayName(unnamed, named)).toBe("Renamed");
    expect(tabRenameChanges(unnamed, draft)).toBe(false);
    const backend = tab("Backend", [tile("a", 0, 0)]);
    expect(tabRenameChanges(backend, tabRenameDraft(backend))).toBe(false);
  });
});
