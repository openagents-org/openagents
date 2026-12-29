/**
 * Why an installed app would not show the Workspace: it has no bundle to load.
 *
 * Thrown by main from `workspace-view:show` and matched by the renderer in the
 * rejected IPC call's message, which Electron prefixes with its own text.
 */
export const WORKSPACE_BUNDLE_MISSING = "workspace-bundle-missing"

/**
 * The id of the All Workspaces page. It is a view like any workspace tab, so
 * opening the list never covers a workspace's page, but it is not a tab: it
 * cannot be closed and is reached from its own button.
 */
export const WORKSPACE_HOME_TAB = "home"

export type WorkspaceTabState = "loading" | "ready" | "failed"

/** One open workspace, as the top bar shows it. Never carries an access token. */
export interface WorkspaceTab {
  /** Opaque and stable for the tab's lifetime; not the workspace's own id. */
  id: string
  /** The workspace's name once its page reports one; the route until then. */
  title: string
  /** Shown beside the title when two open workspaces share a name. */
  slug: string | null
  state: WorkspaceTabState
}

export interface WorkspaceTabsSnapshot {
  /** In display order. */
  tabs: WorkspaceTab[]
  /** A tab id, WORKSPACE_HOME_TAB, or null while nothing has been opened. */
  active: string | null
  /** The All Workspaces page's load state, null until it exists. */
  home: WorkspaceTabState | null
}

/** What the page in a view is, so its router knows which routes are its own. */
export type WorkspaceViewScope =
  | { kind: "home" }
  | { kind: "workspace"; aliases: string[] }

/** The strip shows this many workspace tabs; the rest are in its menu. */
export const MAX_VISIBLE_TABS = 5

/**
 * The tabs the strip shows: the first `limit` in order — MAX_VISIBLE_TABS, or
 * fewer when the window is too narrow for that many — except that the active
 * one is always among them, taking the last slot when it sits further along,
 * as a browser keeps the current tab in view.
 */
export function visibleTabs<T extends { id: string }>(
  tabs: readonly T[],
  active: string | null,
  limit = MAX_VISIBLE_TABS,
): T[] {
  const max = Math.max(1, Math.min(limit, MAX_VISIBLE_TABS))
  if (tabs.length <= max) return [...tabs]
  const shown = tabs.slice(0, max)
  const current = tabs.find((tab) => tab.id === active)
  if (current && !shown.includes(current)) shown[max - 1] = current
  return shown
}

/**
 * The tab a key press asks for, browser-style. Null for any other key.
 *
 * - ⌘1–⌘8 (Ctrl on Windows and Linux) pick that tab, ⌘9 the last one.
 * - Ctrl+Tab goes to the next tab and Ctrl+Shift+Tab to the previous one,
 *   wrapping at the ends. Ctrl on every system, macOS included, as in
 *   browsers and editors there (⌘Tab is the system's app switcher).
 *   Ctrl+PageDown / Ctrl+PageUp do the same, and on macOS so do ⌘⇧] / ⌘⇧[.
 *   From a page that is not a tab (All Workspaces) next is the first tab and
 *   previous the last.
 */
export function shortcutTab(
  input: { type: string; key: string; meta: boolean; control: boolean; shift: boolean; alt: boolean },
  platform: string,
  order: readonly string[],
  active: string | null = null,
): string | null {
  if (input.type !== "keyDown" || input.alt) return null
  const step = tabStep(input, platform)
  if (step !== 0) {
    if (order.length === 0) return null
    const at = active === null ? -1 : order.indexOf(active)
    const next = at < 0
      ? (step > 0 ? 0 : order.length - 1)
      : (at + step + order.length) % order.length
    // Nowhere else to go: leave the key to the page.
    return order[next] === active ? null : order[next]
  }
  const primary = platform === "darwin" ? input.meta && !input.control : input.control && !input.meta
  if (!primary || input.shift) return null
  if (!/^[1-9]$/.test(input.key)) return null
  const n = Number(input.key)
  return (n === 9 ? order[order.length - 1] : order[n - 1]) ?? null
}

/** +1 for a "next tab" key press, -1 for "previous tab", 0 for neither. */
function tabStep(
  input: { key: string; meta: boolean; control: boolean; shift: boolean },
  platform: string,
): -1 | 0 | 1 {
  if (input.control && !input.meta) {
    if (input.key === "Tab") return input.shift ? -1 : 1
    if (!input.shift && input.key === "PageDown") return 1
    if (!input.shift && input.key === "PageUp") return -1
  }
  // With Shift held the bracket keys report as braces.
  if (platform === "darwin" && input.meta && !input.control && input.shift) {
    if (input.key === "]" || input.key === "}") return 1
    if (input.key === "[" || input.key === "{") return -1
  }
  return 0
}
