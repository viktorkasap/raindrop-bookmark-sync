// Three-way reconcile decisions. Pure — no IO, no browser API.
//
// baseline = what both sides looked like after the last successful sync:
//   bookmark → BookmarkLink.contentHash + BookmarkLink.mappingId
//   folder   → FolderMapping.folderName
// Each side is compared against the baseline; the side that changed wins its
// direction. Both changed → conflict → Raindrop wins. No baseline is handled
// by the caller (create/adopt, never delete).

import type { OrderState } from "../types/storage";
import type { Raindrop } from "../types/raindrop";
import { normalizeBookmarkTitle, normalizeUrl } from "../utils/hash";

export interface BookmarkSnapshot {
  /** computeBookmarkHash / computeRaindropHash over url+title */
  hash: string;
  /** FolderMapping.id of the folder/collection the object currently lives in */
  mappingId: string;
}

export type BookmarkAction =
  | "none"
  | "push-update" // browser → Raindrop (content and/or collection move)
  | "pull-update" // Raindrop → browser (content/move; caller recreates if browser side is gone)
  | "delete-in-raindrop" // deleted in browser, Raindrop untouched since baseline
  | "delete-in-browser" // deleted in Raindrop → Raindrop wins even against a browser edit
  | "drop-link"; // gone on both sides — forget the link

export function decideBookmarkAction(
  base: BookmarkSnapshot,
  browserSide: BookmarkSnapshot | null,
  raindropSide: BookmarkSnapshot | null
): BookmarkAction {
  const changed = (s: BookmarkSnapshot): boolean => s.hash !== base.hash || s.mappingId !== base.mappingId;

  if (browserSide && raindropSide) {
    const b = changed(browserSide);
    const r = changed(raindropSide);
    if (!b && !r) return "none";
    if (b && !r) return "push-update";
    return "pull-update"; // r alone, or both changed (conflict → Raindrop wins)
  }
  if (!browserSide && raindropSide) {
    // Deleted in the browser. An untouched raindrop follows the deletion; an
    // edited one is a delete-vs-edit conflict → Raindrop wins → resurrect.
    return changed(raindropSide) ? "pull-update" : "delete-in-raindrop";
  }
  if (browserSide && !raindropSide) {
    // Deleted in Raindrop → Raindrop wins, even if the browser copy was edited.
    return "delete-in-browser";
  }
  return "drop-link";
}

// Name comparison for folder↔collection sync: case-insensitive, trimmed.
// Case/whitespace drift is not a rename.
export function namesMatch(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export type RenameAction = "none" | "push-rename" | "pull-rename";

export function decideRenameAction(baseName: string, browserName: string, raindropName: string): RenameAction {
  if (!namesMatch(raindropName, baseName)) return "pull-rename"; // alone or conflict → Raindrop wins
  if (!namesMatch(browserName, baseName)) return "push-rename";
  return "none";
}

function groupByUrl<T>(items: T[], urlOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const url = normalizeUrl(urlOf(item));
    const group = groups.get(url);
    if (group) group.push(item);
    else groups.set(url, [item]);
  }
  return groups;
}

export function matchBookmarkPairs(
  bookmarks: { id: string; url: string; title: string }[],
  raindrops: Raindrop[],
  previousLinks?: ReadonlyMap<string, { raindropId: number }>
): Map<string, Raindrop> {
  const matches = new Map<string, Raindrop>();
  const browserGroups = groupByUrl(bookmarks, (bookmark) => bookmark.url);
  const remoteGroups = groupByUrl(raindrops, (raindrop) => raindrop.link);
  for (const [url, group] of browserGroups) {
    const remote = remoteGroups.get(url);
    if (!remote) continue;
    if (group.length === 1 && remote.length === 1) {
      matches.set(group[0].id, remote[0]);
      continue;
    }

    const available = new Map(remote.map((raindrop) => [raindrop._id, raindrop]));
    // Full Resync still knows which IDs belonged together. Use that identity
    // within the same URL group before attempting to match titles.
    for (const bookmark of group) {
      const previousId = previousLinks?.get(bookmark.id)?.raindropId;
      const previous = previousId === undefined ? undefined : available.get(previousId);
      if (!previous) continue;
      matches.set(bookmark.id, previous);
      available.delete(previous._id);
    }

    for (const bookmark of group) {
      if (matches.has(bookmark.id)) continue;
      const title = normalizeBookmarkTitle(bookmark.url, bookmark.title);
      const match = Array.from(available.values()).find((raindrop) => normalizeBookmarkTitle(raindrop.link, raindrop.title) === title);
      if (!match) continue;
      matches.set(bookmark.id, match);
      available.delete(match._id);
    }

    // Reserve all ID and title matches first, then adopt each remaining
    // same-URL raindrop at most once before creating any new copies.
    const remaining = available.values();
    for (const bookmark of group) {
      if (matches.has(bookmark.id)) continue;
      const next = remaining.next();
      if (next.done) break;
      matches.set(bookmark.id, next.value);
    }
  }
  return matches;
}

export function sameOrder<T>(a: T[], b: T[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

// Additions and removals can shift indices without reordering any shared ID.
export function sameRelativeOrder(before: number[], after: number[]): boolean {
  const oldIds = new Set(before);
  const newIds = new Set(after);
  return sameOrder(
    before.filter((id) => newIds.has(id)),
    after.filter((id) => oldIds.has(id))
  );
}

export function orderAfterMove(ids: number[], move: { id: number; index: number }): number[] {
  const result = ids.filter((id) => id !== move.id);
  result.splice(move.index, 0, move.id);
  return result;
}

// A restart can see any prefix of our own moves. An unrelated order must
// never be overwritten just because the last verification read was lost.
export function matchesOrderProgress(pending: NonNullable<OrderState["pending"]>, observed: number[]): boolean {
  const { raindropStart, raindropOrder, order } = pending;
  if (!raindropStart || sameRelativeOrder(raindropStart, observed) || sameRelativeOrder(raindropOrder, observed)) return true;
  let working = raindropStart;
  for (const move of planOrderMoves(raindropStart, order, raindropOrder)) {
    working = orderAfterMove(working, move);
    if (sameRelativeOrder(working, observed)) return true;
  }
  return false;
}

export function decideOrder(
  state: OrderState | undefined,
  browserOrder: number[],
  raindropOrder: number[],
  members: number[],
  movedIntoMapping: ReadonlySet<number> = new Set()
): number[] {
  const live = new Set(members);
  const surviving = (ids: number[]): number[] => ids.filter((id) => live.has(id));
  const b = surviving(browserOrder);
  const r = surviving(raindropOrder);
  let preferred = b;
  if (state?.conflictGeneration !== undefined) {
    preferred = r;
  } else if (state?.pending) {
    preferred = surviving(state.pending.order);
  } else if (state?.baseline !== undefined) {
    const baseline = surviving(state.baseline);
    if (!sameRelativeOrder(baseline, r)) {
      preferred = r;
    } else if (sameRelativeOrder(baseline, b)) {
      // Items moved into this mapping on both sides use their Raindrop
      // placement. A bookmark added while order sync was off stays in its
      // browser position when both sides already contain it.
      const baselineIds = new Set(baseline);
      const remoteIds = new Set(r);
      const browserPlacements = b.filter((id) => baselineIds.has(id) || !movedIntoMapping.has(id) || !remoteIds.has(id));
      preferred = insertRemoteOnlyItems(browserPlacements, r);
    }
  }
  return [...new Set([...preferred, ...b, ...r, ...members])];
}

// When neither side reordered the baseline, keep browser placements and
// insert remote-only items before their next shared neighbor.
function insertRemoteOnlyItems(browserOrder: number[], raindropOrder: number[]): number[] {
  const browserIds = new Set(browserOrder);
  const insertions = new Map<number, number[]>();
  let additions: number[] = [];
  for (const id of raindropOrder) {
    if (!browserIds.has(id)) {
      additions.push(id);
    } else if (additions.length > 0) {
      insertions.set(id, additions);
      additions = [];
    }
  }
  return [...browserOrder.flatMap((id) => [...(insertions.get(id) ?? []), id]), ...additions];
}

// Keep unrelated nodes (including the other node type) in their current slots.
export function orderInSlots<T>(current: T[], ordered: T[], previous = current): T[] {
  const members = new Set(ordered);
  const currentIds = new Set(current);
  const previousIds = new Set(previous);
  const layout = [...previous.filter((id) => currentIds.has(id)), ...current.filter((id) => !previousIds.has(id))];
  const unrelated = current.filter((id) => !members.has(id));
  let next = 0;
  let other = 0;
  return layout.map((id) => (members.has(id) ? ordered[next++] : unrelated[other++]));
}

export function planOrderMoves<T>(current: T[], ordered: T[], previous = current): { id: T; index: number }[] {
  const target = orderInSlots(current, ordered, previous);
  if (sameOrder(current, target)) return [];

  const members = new Set(ordered);
  const positions = new Map(target.map((id, index) => [id, index]));
  const retained = new Set<T>();
  let start = 0;
  let lower = -1;
  for (let i = 0; i <= current.length; i++) {
    const atEnd = i === current.length;
    if (!atEnd && members.has(current[i])) continue;
    const upper = atEnd ? target.length : positions.get(current[i])!;
    // Unrelated nodes are fixed anchors. Only nodes that stay between the
    // same anchors can be retained without a move.
    const candidates = current
      .slice(start, i)
      .map((id) => positions.get(id)!)
      .filter((position) => position > lower && position < upper);
    for (const position of longestIncreasingSubsequence(candidates)) {
      retained.add(target[position]);
    }
    if (!atEnd) retained.add(current[i]);
    start = i + 1;
    lower = upper;
  }

  const working = [...current];
  const moves: { id: T; index: number }[] = [];
  // Place each moved node before the next node in the completed suffix.
  // Compute the insertion index after removing it from the simulated list.
  for (let i = target.length - 1; i >= 0; i--) {
    const id = target[i];
    if (retained.has(id)) continue;
    const from = working.indexOf(id);
    working.splice(from, 1);
    const index = i === target.length - 1 ? working.length : working.indexOf(target[i + 1]);
    working.splice(index, 0, id);
    if (from !== index) moves.push({ id, index });
  }
  return moves;
}

function longestIncreasingSubsequence(positions: number[]): number[] {
  // Each tail is the smallest ending position for a subsequence of that length.
  const tails: number[] = [];
  const previous: number[] = [];
  for (const [index, position] of positions.entries()) {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (positions[tails[middle]] < position) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1] : -1;
    tails[low] = index;
  }

  const subsequence: number[] = [];
  for (let i = tails[tails.length - 1] ?? -1; i !== -1; i = previous[i]) {
    subsequence.push(positions[i]);
  }
  return subsequence.reverse();
}
