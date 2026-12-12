import { autoPlace, canAddTile, orderedTiles, removeTile } from "@/data/layout/tiles";
import { sessionTitle } from "@/data/selectors/session";
import type { AgentDef, Session } from "@/data/types/domain";
import {
  isFilesWidget,
  type PaneId,
  type TabId,
  type Tile,
  type WorkspaceLayoutV3,
  type WorkspaceTab,
} from "@/data/types/layout";

/**
 * The most tabs a workspace holds: a ceiling no person reaches, kept so the
 * stored layout stays a bounded document. The server's and the browser's are
 * the same number. Every request tells the server this app reads this many
 * (`X-Spawn-Max-Tabs`, `data/api/client.ts`).
 */
export const MAX_TABS = 64;

/** What the strip and its sheets say when a workspace already holds MAX_TABS tabs. */
export const TAB_LIMIT_MESSAGE = `A workspace can have up to ${MAX_TABS} tabs`;

export function getActiveTab(layout: WorkspaceLayoutV3): WorkspaceTab {
  return (
    layout.tabs.find((tab) => tab.id === layout.active_tab) ?? (layout.tabs[0] as WorkspaceTab)
  );
}

export function setActiveTab(layout: WorkspaceLayoutV3, tabId: TabId): WorkspaceLayoutV3 {
  if (!layout.tabs.some((tab) => tab.id === tabId) || layout.active_tab === tabId) return layout;
  return { ...layout, active_tab: tabId };
}

export function canAddTab(layout: WorkspaceLayoutV3): boolean {
  return layout.tabs.length < MAX_TABS;
}

export function nextTabName(tabs: readonly WorkspaceTab[]): string {
  const names = new Set(tabs.map((tab) => tab.name));
  let suffix = tabs.length + 1;
  while (names.has(`Tab ${suffix}`)) suffix += 1;
  return `Tab ${suffix}`;
}

/** Names the strip gives a new tab ("Tab 3"): such a tab has not been named. */
export function isDefaultTabName(name: string): boolean {
  return /^Tab \d+$/.test(name.trim());
}

/**
 * What a tab's label says. A tab someone named keeps its name; one still
 * called "Tab N" takes its first window's title, and counts the rest — "Fix
 * the login flow + 2". Worked out where it is drawn and never saved, so a
 * chat's name never reaches the stored layout. The browser applies the same
 * rule (web/src/lib/sessions.ts).
 */
export function tabDisplayName(
  tab: Pick<WorkspaceTab, "name" | "layout">,
  sessionsById: ReadonlyMap<string, Session>,
  agents: readonly AgentDef[] = [],
): string {
  if (!isDefaultTabName(tab.name)) return tab.name;
  const windows = orderedTiles(tab.layout.tiles.filter((tile) => !isFilesWidget(tile.widget)))
    .map((tile) => sessionsById.get(tile.session_id))
    .filter((session): session is Session => session !== undefined);
  const first = windows[0];
  if (!first) return tab.name;
  const title = sessionTitle(first, agents);
  return windows.length > 1 ? `${title} + ${windows.length - 1}` : title;
}

/**
 * What a tab's rename field starts with: its stored name, or nothing when it
 * has none of its own ("Tab N", which is drawn as its window's title). The
 * label goes in as the placeholder, so a chat's name reaches the stored
 * layout only if someone types it. The browser does the same
 * (web/src/lib/sessions.ts).
 */
export function tabRenameDraft(tab: Pick<WorkspaceTab, "name">): string {
  return isDefaultTabName(tab.name) ? "" : tab.name;
}

/**
 * Whether a rename typed into the tab's field changes anything: an empty
 * field keeps the tab's name, and so does its stored name.
 */
export function tabRenameChanges(tab: Pick<WorkspaceTab, "name">, value: string): boolean {
  const name = value.trim();
  return name.length > 0 && name !== tab.name;
}

export function addTab(
  layout: WorkspaceLayoutV3,
  id: TabId,
  name = nextTabName(layout.tabs),
): WorkspaceLayoutV3 | null {
  const normalizedName = name.trim().slice(0, 64);
  if (
    !canAddTab(layout) ||
    id.length === 0 ||
    layout.tabs.some((tab) => tab.id === id) ||
    !normalizedName
  ) {
    return null;
  }
  const tab: WorkspaceTab = {
    id,
    name: normalizedName,
    host_id: null,
    cwd: null,
    layout: { version: 3, tiles: [] },
  };
  return { ...layout, active_tab: id, tabs: [...layout.tabs, tab] };
}

export function renameTab(
  layout: WorkspaceLayoutV3,
  tabId: TabId,
  name: string,
): WorkspaceLayoutV3 {
  const normalized = name.trim().slice(0, 64);
  if (!normalized || !layout.tabs.some((tab) => tab.id === tabId)) return layout;
  return {
    ...layout,
    tabs: layout.tabs.map((tab) => (tab.id === tabId ? { ...tab, name: normalized } : tab)),
  };
}

export function reorderTab(
  layout: WorkspaceLayoutV3,
  tabId: TabId,
  toIndex: number,
): WorkspaceLayoutV3 {
  const fromIndex = layout.tabs.findIndex((tab) => tab.id === tabId);
  if (fromIndex < 0 || layout.tabs.length < 2) return layout;
  const target = Math.min(Math.max(0, Math.trunc(toIndex)), layout.tabs.length - 1);
  if (fromIndex === target) return layout;
  const tabs = [...layout.tabs];
  const [tab] = tabs.splice(fromIndex, 1);
  if (!tab) return layout;
  tabs.splice(target, 0, tab);
  return { ...layout, tabs };
}

export function canRemoveTab(layout: WorkspaceLayoutV3, tabId: TabId): boolean {
  return layout.tabs.length > 1 && layout.tabs.some((tab) => tab.id === tabId);
}

export function removeTab(layout: WorkspaceLayoutV3, tabId: TabId): WorkspaceLayoutV3 | null {
  const index = layout.tabs.findIndex((tab) => tab.id === tabId);
  if (index < 0 || !canRemoveTab(layout, tabId)) return null;
  const tabs = layout.tabs.filter((tab) => tab.id !== tabId);
  const active_tab =
    layout.active_tab === tabId
      ? (tabs[Math.max(0, index - 1)]?.id ?? tabs[0]?.id ?? null)
      : layout.active_tab;
  return { ...layout, active_tab, tabs };
}

export function allTiles(layout: WorkspaceLayoutV3): Tile[] {
  return layout.tabs.flatMap((tab) => orderedTiles(tab.layout.tiles));
}

export interface PaneLocation {
  tab: WorkspaceTab;
  tile: Tile;
}

export function findPane(layout: WorkspaceLayoutV3, paneId: PaneId): PaneLocation | null {
  for (const tab of layout.tabs) {
    const tile = tab.layout.tiles.find((candidate) => candidate.session_id === paneId);
    if (tile) return { tab, tile };
  }
  return null;
}

export function canMovePaneToTab(
  layout: WorkspaceLayoutV3,
  paneId: PaneId,
  targetTabId: TabId,
): boolean {
  const source = findPane(layout, paneId);
  const target = layout.tabs.find((tab) => tab.id === targetTabId);
  return Boolean(source && target && source.tab.id !== target.id && canAddTile(target.layout));
}

export function movePaneToTab(
  layout: WorkspaceLayoutV3,
  paneId: PaneId,
  targetTabId: TabId,
): WorkspaceLayoutV3 | null {
  const source = findPane(layout, paneId);
  const target = layout.tabs.find((tab) => tab.id === targetTabId);
  if (!source || !target || source.tab.id === target.id) return null;
  const placement = autoPlace(target.layout.tiles);
  if (!placement.tile) return null;

  const moved = { ...source.tile, ...placement.tile };
  return {
    ...layout,
    tabs: layout.tabs.map((tab) => {
      if (tab.id === source.tab.id) {
        return { ...tab, layout: { ...tab.layout, tiles: removeTile(tab.layout.tiles, paneId) } };
      }
      if (tab.id === target.id) {
        return {
          ...tab,
          layout: { ...tab.layout, tiles: orderedTiles([...placement.tiles, moved]) },
        };
      }
      return tab;
    }),
  };
}

export function removePane(layout: WorkspaceLayoutV3, paneId: PaneId): WorkspaceLayoutV3 {
  const source = findPane(layout, paneId);
  if (!source) return layout;
  return {
    ...layout,
    tabs: layout.tabs.map((tab) =>
      tab.id === source.tab.id
        ? { ...tab, layout: { ...tab.layout, tiles: removeTile(tab.layout.tiles, paneId) } }
        : tab,
    ),
  };
}
