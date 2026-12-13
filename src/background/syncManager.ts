// Sync Manager - Core synchronization logic

import { FolderMapping, BookmarkLink, SyncErrorEntry, SyncErrorType } from "../types/storage";
import { SyncStatus } from "../types/messages";
import { Raindrop, Collection } from "../types/raindrop";
import {
  getSettings,
  updateSettings,
  getFolderMappings,
  addFolderMapping,
  updateFolderMapping,
  updateFolderOrderState,
  isOrderSyncCurrent,
  removeFolderMapping,
  getBookmarkLinks,
  saveBookmarkLinks,
  addBookmarkLink,
  updateBookmarkLink,
  removeBookmarkLink,
  updateSyncStats,
  getSyncStats,
  setSyncErrors,
  isAuthenticated as checkIsAuthenticated,
} from "./storage";
import {
  getAllCollections,
  getChildCollections,
  getAllRaindropsInCollection,
  createRaindrops,
  createCollection,
  updateCollection,
  updateRaindrop,
  deleteRaindrop,
  deleteCollection,
  getCollection,
  getCurrentUser,
} from "./raindropApi";
import { setSyncing } from "./bookmarkListeners";
import browser, { Bookmarks, Alarms } from "webextension-polyfill";
import { logger } from "../utils/logger";
import {
  generateId,
  computeBookmarkHash,
  computeRaindropHash,
  titleForBrowser,
  titleForRaindrop,
  normalizeUrl,
  isValidSyncUrl,
} from "../utils/hash";
import { isBookmarkNode, isFolderNode } from "../utils/bookmarkNode";
import {
  namesMatch,
  decideBookmarkAction,
  decideRenameAction,
  decideOrder,
  matchBookmarkPairs,
  matchesOrderProgress,
  sameOrder,
  sameRelativeOrder,
  orderAfterMove,
  orderInSlots,
  planOrderMoves,
  type BookmarkSnapshot,
} from "./reconcile";
import { getChildCollectionsOf } from "../utils/collections";

// ==================== Initial Sync ====================

export interface InitialSyncResult {
  matched: number;
  createdInRaindrop: number;
  createdInFirefox: number;
  foldersSynced: number;
  errors: string[];
}

// This is a thin wrapper over the unified three-way reconcile:
// build/refresh the folder↔collection subtree, then run one global reconcile
// pass. With no baseline (fresh mapping) the engine unions both sides by
// construction, without duplicate-creation races.
export async function performInitialSync(mapping: FolderMapping): Promise<InitialSyncResult> {
  logger.info(`Starting initial sync for folder: ${mapping.folderName}`);

  // The subtree walk repeats inside reconcileAllMappings — accepted double
  // work on this rare path; the wrapper needs the subtree for foldersSynced.
  // One setSyncing envelope over both (the depth counter nests) so no
  // bookmark event slips through between the tree walk and the engine pass.
  const collectionsCache = await getAllCollections();
  setSyncing(true);
  let subtree: FolderMapping[];
  let r: ReconcileResult;
  try {
    subtree = await reconcileFolderTree(mapping, collectionsCache);
    r = await reconcileAllMappings();
  } finally {
    setSyncing(false);
  }
  const result: InitialSyncResult = {
    matched: r.adopted,
    createdInRaindrop: r.createdInRaindrop,
    createdInFirefox: r.createdInBrowser,
    foldersSynced: subtree.length,
    errors: r.errors,
  };
  logger.info("Initial sync completed", result);
  return result;
}

// ==================== Deletion Propagation ====================

// Distinguish a genuine "bookmark does not exist" rejection from a transient
// error, so deletion catch-up can fail closed. Messages differ per
// browser: Firefox "Bookmark not found"; Chrome "Can't find bookmark for id.".
// A Raindrop API error carrying HTTP 404 — the collection genuinely does not
// exist (deleted). apiRequest attaches `.status` to the thrown error. Used to
// confirm a deletion before acting, so an incomplete collections list or a
// transient/network error never triggers a destructive folder removal.
function isCollectionNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { status?: number }).status === 404;
}

function isBookmarkNotFoundError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  // Must be specifically about a bookmark — guarding a destructive delete, so
  // a generic "... not found" (e.g. "Bookmarks database not found") must miss.
  return (
    /\bbookmark not found\b/.test(msg) || // Firefox
    /can'?t find bookmark/.test(msg) || // Chrome: "Can't find bookmark for id."
    /cannot find bookmark/.test(msg) ||
    /no bookmark (?:with )?id/.test(msg)
  );
}

/**
 * Propagate browser folder deletions to Raindrop (direction A).
 *
 * Bidirectional-delete model: a mapped browser folder that was
 * deleted must delete its Raindrop collection too, then drop the mapping.
 * `deleteCollection` cascades server-side — the Raindrop API removes child
 * collections and moves their raindrops to Trash, so one call handles a
 * whole subtree. Running BEFORE reconcile (and re-fetching the collections
 * cache after) means the deleted collection is gone from the cache, so reconcile
 * never resurrects the folder.
 *
 * Fail-closed like the per-bookmark deletion catch-up: only a *confirmed*
 * "bookmark not found" triggers deletion. A transient error (network, etc.) is
 * treated as "folder still there" so a flaky read never destroys data.
 *
 * The collection must be deleted, not kept: reconcile would re-create the
 * deleted folder from a surviving collection.
 *
 * Returns the ids of the removed mappings.
 */
export async function propagateBrowserFolderDeletions(): Promise<string[]> {
  const mappings = await getFolderMappings();
  const removedIds: string[] = [];

  for (const mapping of mappings) {
    try {
      // Fail-closed: act ONLY on a confirmed "bookmark not found". If get
      // resolves (with anything) the folder exists — keep. A transient error
      // (network, etc.) must never destroy data, so we swallow only the
      // specific not-found rejection and treat everything else as "keep".
      await browser.bookmarks.get(mapping.firefoxFolderId);
      continue; // folder exists → keep
    } catch (error) {
      if (!isBookmarkNotFoundError(error)) {
        logger.warn(`Skipping "${mapping.folderName}" — folder check failed with a non-not-found error`, error);
        continue;
      }
    }

    // Confirmed: the folder no longer exists in the browser → propagate delete.
    logger.info(
      `Folder for mapping "${mapping.folderName}" (${mapping.firefoxFolderId}) was deleted in the browser — deleting Raindrop collection ${mapping.raindropCollectionId} (cascades children; raindrops → Trash) and dropping the mapping`
    );

    let collectionGone = false;
    try {
      await deleteCollection(mapping.raindropCollectionId);
      collectionGone = true;
    } catch (error) {
      if (isCollectionNotFoundError(error)) {
        // Already gone (cascaded by an ancestor deleted earlier this pass).
        collectionGone = true;
      } else {
        // Transient/network failure — do NOT drop the mapping, or the
        // collection would be orphaned in Raindrop with no retry path. Keep it
        // and retry on the next sync. The mapping meanwhile points at a folder
        // that no longer exists; reconcile skips such a mapping (it does not
        // resurrect), so no duplicate is created before the retry succeeds.
        logger.warn(
          `deleteCollection(${mapping.raindropCollectionId}) failed transiently for "${mapping.folderName}" — keeping mapping to retry`,
          error
        );
      }
    }
    if (!collectionGone) continue;

    try {
      // Cascades to child mappings + drops all associated bookmark links.
      await removeFolderMapping(mapping.id);
      removedIds.push(mapping.id);
    } catch (error) {
      // One removal failing must not abort the whole sync.
      logger.error(`Failed to drop mapping "${mapping.folderName}"`, error);
    }
  }

  return removedIds;
}

/**
 * Propagate Raindrop collection deletions to the browser (direction B).
 *
 * The other half of bidirectional delete: a collection deleted on the server
 * removes the mapped browser folder (removeTree cascades child folders) and
 * drops the mapping (+ child mappings + links). Takes the already-fetched
 * collections cache so it shares one API read with the caller and can trust it.
 *
 * Fail-closed (data-loss guard): an EMPTY cache is never acted on. A folder
 * moved elsewhere keeps the same collection id, so only a truly absent id counts
 * as deleted. Must run inside setSyncing() — removeTree fires onRemoved events.
 *
 * Returns the ids of the removed mappings.
 */
export async function propagateRaindropCollectionDeletions(collectionsCache: Collection[]): Promise<string[]> {
  const removedIds: string[] = [];

  // Too dangerous to act on an empty list — a transient wipe would mass-delete
  // every synced folder. getAllCollections throws on fetch failure, but the
  // blast radius of a false "empty" isn't worth it.
  if (collectionsCache.length === 0) {
    logger.warn("Skipping Raindrop-side deletion propagation — empty collections cache");
    return removedIds;
  }

  const liveIds = new Set(collectionsCache.map((c) => c._id));
  const mappings = await getFolderMappings();

  for (const mapping of mappings) {
    if (liveIds.has(mapping.raindropCollectionId)) continue; // collection alive

    // Absent from the cache is NOT proof of deletion — the list could be
    // incomplete (deep nesting, an API quirk). Before destroying a browser
    // folder, CONFIRM the collection is really gone with a direct fetch: a
    // successful fetch means the cache was incomplete → keep; only a 404
    // (confirmed deleted) proceeds; a transient error keeps it (fail-closed).
    try {
      await getCollection(mapping.raindropCollectionId);
      continue; // collection actually exists → cache was incomplete → keep
    } catch (error) {
      if (!isCollectionNotFoundError(error)) {
        logger.warn(
          `Keeping "${mapping.folderName}" — collection ${mapping.raindropCollectionId} existence check failed (non-404), not treating as deleted`,
          error
        );
        continue;
      }
    }

    logger.info(
      `Collection ${mapping.raindropCollectionId} ("${mapping.raindropCollectionName}") was deleted in Raindrop — removing browser folder ${mapping.firefoxFolderId} and dropping the mapping`
    );
    try {
      // Cascades to child folders in the browser.
      await browser.bookmarks.removeTree(mapping.firefoxFolderId);
    } catch (error) {
      // Folder may already be gone (cascaded with a parent removed earlier this
      // pass, or deleted by the user) — tolerate and still drop the mapping.
      logger.warn(`removeTree(${mapping.firefoxFolderId}) failed (may already be gone) for "${mapping.folderName}"`, error);
    }
    try {
      await removeFolderMapping(mapping.id);
      removedIds.push(mapping.id);
    } catch (error) {
      logger.error(`Failed to drop mapping "${mapping.folderName}"`, error);
    }
  }

  return removedIds;
}

// ==================== Unified Three-Way Reconcile ====================

// Stale-tolerant storage lock: only one reconcile at a time, surviving MV3 SW
// restarts.
const RECONCILE_LOCK_KEY = "reconcile_lock";
const RECONCILE_LOCK_TIMEOUT = 5 * 60 * 1000;
let reconcileRunning = false;

async function acquireReconcileLock(): Promise<boolean> {
  if (reconcileRunning) return false;
  reconcileRunning = true;
  let acquired = false;
  try {
    const result = await browser.storage.local.get(RECONCILE_LOCK_KEY);
    const lock = result[RECONCILE_LOCK_KEY] as { timestamp: number } | undefined;
    if (lock && Date.now() - lock.timestamp < RECONCILE_LOCK_TIMEOUT) return false;
    await browser.storage.local.set({
      [RECONCILE_LOCK_KEY]: { timestamp: Date.now() },
    });
    acquired = true;
    return true;
  } finally {
    if (!acquired) reconcileRunning = false;
  }
}

async function releaseReconcileLock(): Promise<void> {
  try {
    await browser.storage.local.remove(RECONCILE_LOCK_KEY);
  } finally {
    reconcileRunning = false;
  }
}

// One shape for every link the reconcile creates — keeps the BookmarkLink
// schema in a single place across the adopt/create paths.
function buildLink(
  firefoxId: string,
  raindropId: number,
  url: string,
  title: string,
  contentHash: string,
  mappingId: string
): BookmarkLink {
  return {
    id: generateId(),
    firefoxId,
    raindropId,
    url,
    title,
    lastModified: Date.now(),
    contentHash,
    syncStatus: "synced",
    mappingId,
  };
}

export interface ReconcileResult {
  busy?: true; // another pass holds the reconcile lock
  pushed: number; // browser→Raindrop updates/moves, including order writes
  pulled: number; // Raindrop→browser updates/moves/resurrections, including order writes
  createdInRaindrop: number; // no-baseline browser-only bookmarks
  createdInBrowser: number; // no-baseline raindrop-only bookmarks
  adopted: number; // URL-matched pairs linked without creating anything
  deletedInRaindrop: number;
  deletedInBrowser: number;
  errors: string[];
}

async function syncMappingOrder({
  mapping,
  key,
  pairs,
  browserBefore,
  raindropBefore,
  collections,
  refreshBookmarks,
  generation,
}: {
  mapping: FolderMapping;
  key: "bookmarkOrder" | "folderOrder";
  pairs: { browserId: string; raindropId: number; movedIntoMapping: boolean }[];
  browserBefore: string[];
  raindropBefore: number[];
  collections: Collection[];
  refreshBookmarks: boolean;
  generation: number;
}): Promise<{ pushed: number; pulled: number }> {
  const folderChildren = key === "folderOrder" ? await browser.bookmarks.getChildren(mapping.firefoxFolderId) : undefined;
  const childCollections = getChildCollectionsOf(mapping.raindropCollectionId, collections).sort((a, b) => a.sort - b.sort);
  if (folderChildren) {
    // Moved folders stay mapped, but only current siblings on both sides can share an order.
    pairs = pairs.filter((p) => folderChildren.some((n) => n.id === p.browserId) && childCollections.some((c) => c._id === p.raindropId));
  }
  const stored = mapping[key];
  const pending = (stored?.pending?.generation ?? 0) === generation ? stored?.pending : undefined;
  const remoteConflict = stored?.conflictGeneration === generation || (pending && !matchesOrderProgress(pending, raindropBefore));
  const state = {
    baseline: stored?.baseline,
    conflictGeneration: remoteConflict ? generation : undefined,
    pending: remoteConflict ? undefined : pending,
  };
  const members = pairs.map((p) => p.raindropId);
  const byBrowser = new Map(pairs.map((p) => [p.browserId, p.raindropId]));
  const byRaindrop = new Map(pairs.map((p) => [p.raindropId, p.browserId]));
  const movedIntoMapping = new Set(pairs.filter((p) => p.movedIntoMapping).map((p) => p.raindropId));
  const target = decideOrder(
    state,
    browserBefore.filter((id) => byBrowser.has(id)).map((id) => byBrowser.get(id)!),
    raindropBefore,
    members,
    movedIntoMapping
  );
  let pushed = 0;
  let pulled = 0;

  if (members.length > 1 || state.pending || refreshBookmarks) {
    const children = folderChildren ?? (await browser.bookmarks.getChildren(mapping.firefoxFolderId));
    const childIds = children.map((node) => node.id);
    let currentRemoteIds = raindropBefore;
    if (key === "folderOrder") {
      currentRemoteIds = childCollections.map((item) => item._id);
    } else if (refreshBookmarks) {
      const updated = await getAllRaindropsInCollection(mapping.raindropCollectionId, true);
      currentRemoteIds = updated.map((item) => item._id);
    }
    const currentBrowserIds = new Set(childIds);
    const currentRaindropIds = new Set(currentRemoteIds);
    if (pairs.some((p) => !currentBrowserIds.has(p.browserId) || !currentRaindropIds.has(p.raindropId))) {
      throw new Error("Order members changed during sync; sorting skipped for this pass");
    }

    const browserTarget = target.map((id) => byRaindrop.get(id)!);
    const browserLayout = orderInSlots(childIds, browserTarget, state.pending?.browserOrder);
    const browserMoves = planOrderMoves(childIds, browserTarget, browserLayout);
    const remoteTarget = orderInSlots(currentRemoteIds, target, state.pending?.raindropOrder);
    const remoteChanged = !sameOrder(currentRemoteIds, remoteTarget);
    const readRemoteOrder = async (): Promise<number[]> => {
      if (key === "bookmarkOrder") {
        return (await getAllRaindropsInCollection(mapping.raindropCollectionId, true)).map((item) => item._id);
      }
      // A collection move renumbers siblings. Use server ranks in later mappings.
      const refreshed = await getChildCollections();
      collections.splice(0, collections.length, ...collections.filter((item) => !item.parent), ...refreshed);
      return getChildCollectionsOf(mapping.raindropCollectionId, collections)
        .sort((a, b) => a.sort - b.sort)
        .map((item) => item._id);
    };
    const deferToRaindrop = () =>
      updateFolderOrderState(mapping.id, key, { baseline: state.baseline, conflictGeneration: generation }, generation);
    if (remoteChanged) {
      // A membership refresh already read the latest order. Our own writes can
      // change membership, but must not mask a concurrent reorder of existing IDs.
      const latest = refreshBookmarks ? currentRemoteIds : await readRemoteOrder();
      const reordered = !sameRelativeOrder(raindropBefore, latest);
      if (reordered || !sameOrder(currentRemoteIds, latest)) {
        if (reordered) await deferToRaindrop();
        throw new Error("Raindrop order or members changed during sync; sorting skipped for this pass");
      }
    }
    if (browserMoves.length || remoteChanged) {
      const next = { order: target, browserOrder: browserLayout, raindropOrder: remoteTarget, raindropStart: currentRemoteIds, generation };
      const saved = await updateFolderOrderState(mapping.id, key, { baseline: state.baseline, pending: next }, generation);
      if (!saved) return { pushed, pulled };

      if (remoteChanged) {
        const moves = planOrderMoves(currentRemoteIds, target, remoteTarget);
        let confirmed = currentRemoteIds;
        for (const move of moves) {
          if (!(await isOrderSyncCurrent(generation))) return { pushed, pulled };
          if (key === "bookmarkOrder") {
            await updateRaindrop(move.id, { order: move.index });
          } else {
            // Raindrop's client reorders collections with order; sort is the returned rank.
            await updateCollection(move.id, { parentId: mapping.raindropCollectionId, order: move.index });
          }
          pushed++;
          // Later moves can mask a concurrent edit or a silently ignored PUT.
          if (!(await isOrderSyncCurrent(generation))) return { pushed, pulled };
          const observed = await readRemoteOrder();
          const expected = pushed === moves.length ? remoteTarget : orderAfterMove(confirmed, move);
          if (sameOrder(observed, expected)) {
            confirmed = observed;
            continue;
          }
          if (sameOrder(observed, confirmed)) {
            throw new Error("Raindrop order verification failed; saved target will be retried on the next sync");
          }
          await deferToRaindrop();
          throw new Error("Raindrop order changed during the write. Discarded the saved target.");
        }
      }

      const isFirefox = typeof browser.runtime.getBrowserInfo === "function";
      for (const move of browserMoves) {
        if (!(await isOrderSyncCurrent(generation))) return { pushed, pulled };
        const oldIndex = childIds.indexOf(move.id);
        // Chrome counts the insertion position before removing the node; Firefox counts after.
        const index = !isFirefox && move.index > oldIndex ? move.index + 1 : move.index;
        await browser.bookmarks.move(move.id, { index });
        childIds.splice(oldIndex, 1);
        childIds.splice(move.index, 0, move.id);
        pulled++;
      }

      if (!(await isOrderSyncCurrent(generation))) return { pushed, pulled };
      if (browserMoves.length) {
        const verifiedChildren = await browser.bookmarks.getChildren(mapping.firefoxFolderId);
        if (
          !sameOrder(
            verifiedChildren.map((n) => n.id),
            browserLayout
          )
        ) {
          throw new Error(`${isFirefox ? "Firefox" : "Chrome"} order verification failed; saved target will be retried on the next sync`);
        }
      }
    }
  }

  if (stored?.pending || stored?.conflictGeneration !== undefined || state.baseline === undefined || !sameOrder(state.baseline, target)) {
    await updateFolderOrderState(mapping.id, key, { baseline: target }, generation);
  }
  return { pushed, pulled };
}

// NOTE: no `settings.enabled` guard here — the toggle gates only the
// AUTOMATIC triggers (periodic alarm in handleSyncAlarm, event-driven path).
// Manual "Sync Now" / "Full Resync" call this directly and must run
// regardless.
export async function reconcileAllMappings({ rebuildLinks = false } = {}): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    pushed: 0,
    pulled: 0,
    createdInRaindrop: 0,
    createdInBrowser: 0,
    adopted: 0,
    deletedInRaindrop: 0,
    deletedInBrowser: 0,
    errors: [],
  };

  if (!(await acquireReconcileLock())) {
    logger.debug("Reconcile already in progress (lock held), skipping");
    result.busy = true;
    if (rebuildLinks) result.errors.push("A sync is already running. Try Full Resync again after it finishes.");
    return result;
  }

  // Structured errors for the UI: same messages as result.errors,
  // plus a short `type` (which operation failed) so the Options panel can show
  // "type — message". Persisted (replace-all) at pass end, so a clean pass
  // clears them and a re-run reflects only the current state.
  const errorEntries: SyncErrorEntry[] = [];
  const recordError = (type: SyncErrorType, message: string): void => {
    result.errors.push(message);
    errorEntries.push({ type, message });
  };

  setSyncing(true);
  try {
    const settings = await getSettings();
    const syncOrder = settings.syncOrder === true;
    const generation = settings.syncOrderGeneration ?? 0;
    // Structural passes first: folder deletions, then collection deletions.
    await propagateBrowserFolderDeletions();
    if ((await getFolderMappings()).length === 0) {
      await setSyncErrors([]);
      return result;
    }

    const collectionsCache = await getAllCollections();
    await propagateRaindropCollectionDeletions(collectionsCache);

    const collectionsBefore = syncOrder ? collectionsCache.slice() : [];
    const folderChildrenBefore = syncOrder ? new Map<string, Bookmarks.BookmarkTreeNode[]>() : undefined;
    const failedFolderTrees = new Set<string>();
    const uncertainBookmarkMappings = new Set<string>();
    const failedMoveLinks = new Set<string>();
    const changedRaindropCollections = new Set<number>();

    for (const root of (await getFolderMappings()).filter((m) => m.depth === 0)) {
      try {
        await reconcileFolderTree(root, collectionsCache, 0, { syncOrder, childrenBefore: folderChildrenBefore });
      } catch (error) {
        failedFolderTrees.add(root.id);
        const msg = `Failed to reconcile folder tree for ${root.folderName}: ${error}`;
        recordError("folder", msg);
        logger.error(msg);
      }
    }

    const allMappings = await getFolderMappings();
    const mappingById = new Map(allMappings.map((m) => [m.id, m]));
    const existingCollectionIds = new Set(collectionsCache.map((c) => c._id));

    // ---- Snapshot both sides globally (cross-mapping move detection) ----
    // A mapping whose side could not be read is UNAVAILABLE: its links are
    // skipped entirely, so a failed read never looks like "everything deleted"
    // (deletion-safety guard).
    const unavailable = new Set<string>();

    const raindropsByMapping = new Map<string, Raindrop[]>();
    const raindropLoc = new Map<number, { raindrop: Raindrop; mappingId: string }>();
    for (const m of allMappings) {
      if (!existingCollectionIds.has(m.raindropCollectionId)) {
        logger.warn(`Collection ${m.raindropCollectionId} ("${m.raindropCollectionName}") not in cache, skipping mapping ${m.folderName}`);
        unavailable.add(m.id);
        continue;
      }
      try {
        const drops = await getAllRaindropsInCollection(m.raindropCollectionId, syncOrder);
        raindropsByMapping.set(m.id, drops);
        for (const r of drops) raindropLoc.set(r._id, { raindrop: r, mappingId: m.id });
      } catch (error) {
        unavailable.add(m.id);
        recordError("fetch", `Failed to fetch raindrops for ${m.folderName}: ${error}`);
      }
    }

    const browserByMapping = new Map<string, Bookmarks.BookmarkTreeNode[]>();
    const browserLoc = new Map<string, { node: Bookmarks.BookmarkTreeNode; mappingId: string }>();
    for (const m of allMappings) {
      try {
        const children = (await browser.bookmarks.getChildren(m.firefoxFolderId)).filter(isBookmarkNode);
        browserByMapping.set(m.id, children);
        for (const b of children) browserLoc.set(b.id, { node: b, mappingId: m.id });
      } catch (error) {
        unavailable.add(m.id);
        logger.warn(`Failed to read browser folder for ${m.folderName}, skipping mapping`, error);
      }
    }

    // ---- Phase 1: linked bookmarks (baseline exists) — three-way per link ----
    const storedLinks = await getBookmarkLinks();
    const allLinks = rebuildLinks ? [] : storedLinks;
    const previousLinks = rebuildLinks ? new Map(storedLinks.map((link) => [link.firefoxId, link])) : undefined;
    for (const link of allLinks) {
      if (!mappingById.has(link.mappingId) || unavailable.has(link.mappingId)) continue;
      const bLoc = browserLoc.get(link.firefoxId);
      const rLoc = raindropLoc.get(link.raindropId);
      // A side that resolved into an unavailable mapping can't be judged — skip.
      if ((bLoc && unavailable.has(bLoc.mappingId)) || (rLoc && unavailable.has(rLoc.mappingId))) {
        continue;
      }

      if (!bLoc) {
        // Not under any mapped folder. Deleted, or moved out of synced scope
        // (both mean "absent"), or an unreadable state — verify fail-closed.
        try {
          await browser.bookmarks.get(link.firefoxId); // alive → departed scope → absent
        } catch (error) {
          if (!isBookmarkNotFoundError(error)) continue; // can't verify → retry next pass
        }
      }

      const base: BookmarkSnapshot = { hash: link.contentHash, mappingId: link.mappingId };
      const browserSnap =
        bLoc && bLoc.node.url
          ? {
              hash: computeBookmarkHash(bLoc.node.url, bLoc.node.title),
              mappingId: bLoc.mappingId,
            }
          : null;
      const raindropSnap = rLoc
        ? {
            hash: computeRaindropHash(rLoc.raindrop.link, rLoc.raindrop.title),
            mappingId: rLoc.mappingId,
          }
        : null;

      try {
        switch (decideBookmarkAction(base, browserSnap, raindropSnap)) {
          case "none":
            break;
          case "push-update": {
            const target = mappingById.get(bLoc!.mappingId)!;
            const updates: Record<string, unknown> = {
              link: bLoc!.node.url,
              title: titleForRaindrop(bLoc!.node.url!, bLoc!.node.title),
            };
            if (bLoc!.mappingId !== link.mappingId) {
              updates.collection = { $id: target.raindropCollectionId }; // move preserves _id
            }
            await updateRaindrop(link.raindropId, updates);
            if (updates.collection) {
              changedRaindropCollections.add(rLoc!.raindrop.collection.$id);
              changedRaindropCollections.add(target.raindropCollectionId);
            }
            await updateBookmarkLink(link.id, {
              url: bLoc!.node.url!,
              title: bLoc!.node.title,
              contentHash: browserSnap!.hash,
              mappingId: bLoc!.mappingId,
              lastModified: Date.now(),
              syncStatus: "synced",
            });
            result.pushed++;
            break;
          }
          case "pull-update": {
            const target = mappingById.get(rLoc!.mappingId)!;
            let firefoxId = link.firefoxId;
            if (!bLoc) {
              // Delete-vs-edit conflict → Raindrop wins → resurrect in browser.
              const created = await browser.bookmarks.create({
                parentId: target.firefoxFolderId,
                title: rLoc!.raindrop.title,
                url: rLoc!.raindrop.link,
              });
              firefoxId = created.id;
            } else {
              if (browserSnap!.hash !== raindropSnap!.hash) {
                await browser.bookmarks.update(link.firefoxId, {
                  title: titleForBrowser(rLoc!.raindrop.link, rLoc!.raindrop.title, bLoc.node.title, link.url),
                  url: rLoc!.raindrop.link,
                });
              }
              if (bLoc.mappingId !== rLoc!.mappingId) {
                await browser.bookmarks.move(link.firefoxId, {
                  parentId: target.firefoxFolderId,
                });
              }
            }
            await updateBookmarkLink(link.id, {
              firefoxId,
              url: rLoc!.raindrop.link,
              title: rLoc!.raindrop.title,
              contentHash: raindropSnap!.hash,
              mappingId: rLoc!.mappingId,
              lastModified: Date.now(),
              syncStatus: "synced",
            });
            result.pulled++;
            break;
          }
          case "delete-in-raindrop":
            await deleteRaindrop(link.raindropId); // Raindrop Trash keeps it recoverable
            changedRaindropCollections.add(rLoc!.raindrop.collection.$id);
            await removeBookmarkLink(link.id);
            result.deletedInRaindrop++;
            break;
          case "delete-in-browser":
            try {
              await browser.bookmarks.remove(link.firefoxId);
            } catch {
              // already gone
            }
            await removeBookmarkLink(link.id);
            result.deletedInBrowser++;
            break;
          case "drop-link":
            await removeBookmarkLink(link.id);
            break;
        }
      } catch (error) {
        // A content-only failure leaves both ordering IDs in place. Re-read
        // only collections whose membership might have changed.
        if (browserSnap?.mappingId !== base.mappingId || raindropSnap?.mappingId !== base.mappingId) {
          // Keep the link for the next content retry. Its two ends aren't
          // confirmed siblings, so leave its slot alone while sorting the rest.
          if (bLoc && rLoc && bLoc.mappingId !== rLoc.mappingId) failedMoveLinks.add(link.id);
          uncertainBookmarkMappings.add(link.mappingId);
          if (bLoc) uncertainBookmarkMappings.add(bLoc.mappingId);
          if (rLoc) uncertainBookmarkMappings.add(rLoc.mappingId);
        }
        recordError("sync", `Reconcile failed for "${link.title}": ${error}`);
      }
    }

    // ---- Phases 2+3: no baseline → union/merge, never delete ----
    // Retire stale deletion baselines before Full Resync creates either side.
    // A restart can then adopt a recreated item even if its new ID wasn't saved.
    // Keep existing pairs for duplicate URLs and don't touch unreadable mappings.
    if (rebuildLinks) {
      const recoverable = storedLinks.filter(
        (link) => unavailable.has(link.mappingId) || (browserLoc.has(link.firefoxId) && raindropLoc.has(link.raindropId))
      );
      if (recoverable.length !== storedLinks.length) await saveBookmarkLinks(recoverable);
    }
    const rebuiltLinks = rebuildLinks ? storedLinks.filter((link) => unavailable.has(link.mappingId)) : undefined;
    const linksAfter = rebuiltLinks ?? (await getBookmarkLinks());
    const linkedFirefoxIds = new Set(linksAfter.map((l) => l.firefoxId));
    const linkedRaindropIds = new Set(linksAfter.map((l) => l.raindropId));
    const linkedUrls = new Set(linksAfter.map((l) => normalizeUrl(l.url)));
    // Anything that HAD a baseline entering phase 1 was fully handled there.
    // The side snapshots are stale by now (a raindrop deleted in phase 1 is
    // still in raindropsByMapping, a removed bookmark still in
    // browserByMapping) — without this union a phase-1 deletion would be
    // resurrected here as a "new" object, oscillating on every pass.
    for (const l of allLinks) {
      linkedFirefoxIds.add(l.firefoxId);
      linkedRaindropIds.add(l.raindropId);
      linkedUrls.add(normalizeUrl(l.url));
    }

    const recordLink = async (link: BookmarkLink): Promise<void> => {
      if (rebuiltLinks) rebuiltLinks.push(link);
      else await addBookmarkLink(link);
      linkedFirefoxIds.add(link.firefoxId);
      linkedRaindropIds.add(link.raindropId);
      linkedUrls.add(normalizeUrl(link.url));
    };

    for (const m of allMappings) {
      if (unavailable.has(m.id)) continue;

      const raindropCandidates = (raindropsByMapping.get(m.id) ?? []).filter((raindrop) => !linkedRaindropIds.has(raindrop._id));
      const browserCandidates = (browserByMapping.get(m.id) ?? []).filter(
        (node): node is Bookmarks.BookmarkTreeNode & { url: string } =>
          !!node.url && isValidSyncUrl(node.url) && !linkedFirefoxIds.has(node.id)
      );
      const matches = matchBookmarkPairs(browserCandidates, raindropCandidates, previousLinks);
      const matchedRaindropIds = new Set(Array.from(matches.values(), (raindrop) => raindrop._id));

      // Phase 2: adopt resolved pairs, then create remaining browser bookmarks.
      const toCreate: typeof browserCandidates = [];
      for (const node of browserCandidates) {
        const match = matches.get(node.id);
        if (match) {
          // Same URL on both sides → adopt: link them; Raindrop wins content.
          try {
            if (computeBookmarkHash(node.url, node.title) !== computeRaindropHash(match.link, match.title)) {
              await browser.bookmarks.update(node.id, {
                title: match.title,
                url: match.link,
              });
            }
            await recordLink(buildLink(node.id, match._id, match.link, match.title, computeRaindropHash(match.link, match.title), m.id));
            result.adopted++;
          } catch (error) {
            const previous = previousLinks?.get(node.id);
            if (previous?.raindropId === match._id) await recordLink(previous);
            // One bad adoption must not abort the rest of the pass.
            recordError("sync", `Failed to adopt "${node.title}": ${error}`);
          }
        } else {
          toCreate.push(node);
        }
      }
      if (toCreate.length > 0) {
        try {
          const created = await createRaindrops(
            toCreate.map((b) => ({
              link: b.url,
              title: titleForRaindrop(b.url, b.title),
              collection: { $id: m.raindropCollectionId },
            }))
          );
          changedRaindropCollections.add(m.raindropCollectionId);
          const createdMatches = matchBookmarkPairs(toCreate, created);
          for (const node of toCreate) {
            const createdDrop = createdMatches.get(node.id);
            if (!createdDrop || linkedRaindropIds.has(createdDrop._id)) continue;
            await recordLink(
              buildLink(
                node.id,
                createdDrop._id,
                createdDrop.link,
                createdDrop.title,
                computeBookmarkHash(createdDrop.link, createdDrop.title),
                m.id
              )
            );
            result.createdInRaindrop++;
          }
        } catch (error) {
          uncertainBookmarkMappings.add(m.id);
          recordError("create", `Bulk create in Raindrop failed for ${m.folderName}: ${error}`);
        }
      }

      // Phase 3: raindrop-only → create in browser (URL-dedup loop-killer kept).
      const unpairedByUrl = new Map(
        raindropCandidates
          .filter((raindrop) => !matchedRaindropIds.has(raindrop._id) && !linkedRaindropIds.has(raindrop._id))
          .map((raindrop) => [normalizeUrl(raindrop.link), raindrop])
      );
      for (const [normalized, r] of unpairedByUrl) {
        if (linkedUrls.has(normalized)) {
          logger.debug(`Raindrop ${r._id} URL already linked, skipping duplicate`);
          continue;
        }
        try {
          const created = await browser.bookmarks.create({
            parentId: m.firefoxFolderId,
            title: r.title,
            url: r.link,
          });
          await recordLink(buildLink(created.id, r._id, r.link, r.title, computeRaindropHash(r.link, r.title), m.id));
          result.createdInBrowser++;
        } catch (error) {
          uncertainBookmarkMappings.add(m.id);
          recordError("create", `Failed to create bookmark for "${r.title}": ${error}`);
        }
      }

      await updateFolderMapping(m.id, { lastSync: Date.now() });
    }

    if (rebuiltLinks) await saveBookmarkLinks(rebuiltLinks);

    if (syncOrder && (await isOrderSyncCurrent(generation))) {
      // Membership is settled before sorting; direction still uses pre-write snapshots.
      const finalLinks = await getBookmarkLinks();
      const previousMappingByRaindrop = new Map(storedLinks.map((link) => [link.raindropId, link.mappingId]));
      for (const m of allMappings) {
        let ancestor: FolderMapping | undefined = m;
        while (ancestor && !failedFolderTrees.has(ancestor.id)) {
          ancestor = ancestor.parentMappingId ? mappingById.get(ancestor.parentMappingId) : undefined;
        }
        if (ancestor || unavailable.has(m.id)) continue;
        const bookmarks = finalLinks.filter((l) => l.mappingId === m.id && !failedMoveLinks.has(l.id));
        const folders = allMappings.filter((child) => child.depth > 0 && child.id !== m.id);
        for (const key of ["bookmarkOrder", "folderOrder"] as const) {
          try {
            const sorted = await syncMappingOrder({
              mapping: m,
              key,
              pairs:
                key === "bookmarkOrder"
                  ? bookmarks.map((link) => ({
                      browserId: link.firefoxId,
                      raindropId: link.raindropId,
                      movedIntoMapping: (previousMappingByRaindrop.get(link.raindropId) ?? m.id) !== m.id,
                    }))
                  : folders.map((folder) => ({
                      browserId: folder.firefoxFolderId,
                      raindropId: folder.raindropCollectionId,
                      movedIntoMapping: folder.parentMappingId !== m.id,
                    })),
              browserBefore:
                (key === "bookmarkOrder" ? browserByMapping.get(m.id) : folderChildrenBefore?.get(m.id))?.map((n) => n.id) ?? [],
              raindropBefore:
                key === "bookmarkOrder"
                  ? (raindropsByMapping.get(m.id) ?? []).map((r) => r._id)
                  : getChildCollectionsOf(m.raindropCollectionId, collectionsBefore)
                      .sort((a, b) => a.sort - b.sort)
                      .map((c) => c._id),
              collections: collectionsCache,
              refreshBookmarks:
                key === "bookmarkOrder" && (changedRaindropCollections.has(m.raindropCollectionId) || uncertainBookmarkMappings.has(m.id)),
              generation,
            });
            result.pushed += sorted.pushed;
            result.pulled += sorted.pulled;
          } catch (error) {
            recordError(key === "bookmarkOrder" ? "sync" : "folder", `Failed to sync ${key} for ${m.folderName}: ${error}`);
          }
        }
      }
    }

    // Persist this pass's outcome (replace-all: clean → []). A failure to WRITE
    // the results is not a sync failure — the work already happened — so log it
    // rather than let it fall into the pass-aborted catch below and get
    // mislabelled as a 'connection' error.
    try {
      await setSyncErrors(errorEntries);
      await updateSyncStats({
        lastSyncTime: Date.now(),
        lastSyncStatus: result.errors.length === 0 ? "success" : "partial",
      });
    } catch (persistError) {
      logger.error("Failed to persist reconcile results", persistError);
    }
    logger.info("Reconcile completed", result);
    return result;
  } catch (error) {
    // A failure that aborted the whole pass (e.g. the collection fetch threw —
    // offline / server down / bad token). Surface it in the panel as a
    // connection error so a fully-failed background pass isn't silent.
    recordError("connection", `Sync failed: ${error}`);
    await setSyncErrors(errorEntries);
    await updateSyncStats({ lastSyncTime: Date.now(), lastSyncStatus: "failed" });
    throw error;
  } finally {
    setSyncing(false);
    await releaseReconcileLock();
  }
}

// ==================== Nested Folder Sync ====================

// Safety ceiling against runaway recursion, not a feature limit: Raindrop.io
// accepts at least 8 levels of nesting, and real bookmark trees are
// rarely deeper than a handful. 20 covers any realistic tree while still
// bounding pathological cases. Raise if a real use case needs it.
const MAX_SYNC_DEPTH = 20;

/**
 * Recursive structural reconciliation of a mapped folder↔collection pair.
 * Walks both sides' children, creates whatever is missing
 * (folders, collections, child mappings), and recurses. Idempotent:
 * re-running on an already reconciled tree creates nothing.
 *
 * Returns every mapping in the subtree, including `mapping` itself.
 */
export async function reconcileFolderTree(
  mapping: FolderMapping,
  collectionsCache: Collection[],
  depth = 0,
  options?: { syncOrder: boolean; childrenBefore?: Map<string, Bookmarks.BookmarkTreeNode[]> }
): Promise<FolderMapping[]> {
  const result: FolderMapping[] = [mapping];

  if (depth >= MAX_SYNC_DEPTH) {
    logger.warn(`Max sync depth (${MAX_SYNC_DEPTH}) reached, stopping reconciliation`);
    return result;
  }

  // The mapping's own collection is gone (root resurrection is out of scope):
  // reconciling anyway would create child collections under a dead parent id.
  // Bail out; the pull guard already skips this mapping.
  if (!collectionsCache.some((c) => c._id === mapping.raindropCollectionId)) {
    logger.warn(
      `Collection ${mapping.raindropCollectionId} ("${mapping.raindropCollectionName}") not found, skipping reconciliation for ${mapping.folderName}`
    );
    return result;
  }

  setSyncing(true);
  try {
    // Existing mappings are authoritative: a pair
    // already linked by a mapping is never re-matched by name.
    const allMappings = await getFolderMappings();
    const mappingByCollectionId = new Map<number, FolderMapping>();
    for (const m of allMappings) {
      mappingByCollectionId.set(m.raindropCollectionId, m);
    }

    const mappingByFolderId = new Map<string, FolderMapping>();
    for (const m of allMappings) {
      mappingByFolderId.set(m.firefoxFolderId, m);
    }

    // Initial sync and standalone folder sync enter here without a reconcile snapshot.
    const ordering = options ?? { syncOrder: (await getSettings()).syncOrder === true };
    const browserChildren = await browser.bookmarks.getChildren(mapping.firefoxFolderId);
    ordering.childrenBefore?.set(mapping.id, browserChildren.slice());
    const subfolders = browserChildren.filter(isFolderNode);

    // Unmapped browser subfolders → match an existing child collection by
    // name (discovery only — existing mappings already handled above), or
    // create a new collection.
    for (const subfolder of subfolders) {
      const linkedMapping = mappingByFolderId.get(subfolder.id);
      if (linkedMapping) {
        // A collection deleted in Raindrop while its folder lives on is
        // handled by propagateRaindropCollectionDeletions (Direction B),
        // which runs before reconcile and removes the folder + mapping. So
        // there is nothing to resurrect here — the linked pair is handled by
        // the collection pass below.
        continue;
      }

      const nameMatch = getChildCollectionsOf(mapping.raindropCollectionId, collectionsCache).find(
        (c) => !mappingByCollectionId.has(c._id) && namesMatch(c.title, subfolder.title)
      );

      const childCollection =
        nameMatch ??
        (await createCollection({
          title: subfolder.title,
          parent: { $id: mapping.raindropCollectionId },
        }));
      if (!nameMatch) {
        collectionsCache.push(childCollection); // visible to recursion below
      }

      const childMapping: FolderMapping = {
        id: generateId(),
        firefoxFolderId: subfolder.id,
        raindropCollectionId: childCollection._id,
        folderName: subfolder.title,
        raindropCollectionName: childCollection.title,
        parentMappingId: mapping.id,
        depth: mapping.depth + 1,
        lastSync: 0,
      };
      await addFolderMapping(childMapping);
      // Make the freshly created child collection visible to the collection
      // pass below so it is not processed a second time.
      mappingByCollectionId.set(childCollection._id, childMapping);
    }

    // Recompute AFTER the browser pass so freshly created collections are
    // included — their subtrees still need recursion.
    const childCollections = getChildCollectionsOf(mapping.raindropCollectionId, collectionsCache);
    if (ordering.syncOrder) childCollections.sort((a, b) => a.sort - b.sort);

    for (const childCollection of childCollections) {
      const existingMapping = mappingByCollectionId.get(childCollection._id);

      let childMapping: FolderMapping;
      if (existingMapping) {
        childMapping = existingMapping;

        // Locate the mapped browser folder — a direct child, or moved
        // elsewhere but still alive (verify with bookmarks.get; "not a direct
        // child" alone is not proof of deletion). A folder deleted in the
        // browser is removed together with its collection by
        // propagateBrowserFolderDeletions (Direction A) before reconcile
        // runs, so reaching here with a genuinely missing folder is an
        // inconsistent state — skip it (Direction A cleans it next pass)
        // rather than resurrecting it.
        let browserFolder = subfolders.find((f) => f.id === existingMapping.firefoxFolderId);
        if (!browserFolder) {
          try {
            [browserFolder] = await browser.bookmarks.get(childMapping.firefoxFolderId);
          } catch {
            browserFolder = undefined;
          }
        }
        if (!browserFolder) continue;

        // Rename B↔R: three-way against the baseline name
        // (mapping.folderName = the name at last sync). Changed only in the
        // browser → push to Raindrop; changed only in Raindrop → pull;
        // both → conflict → Raindrop wins. ci+trim drift is not a rename.
        const renameAction = decideRenameAction(existingMapping.folderName, browserFolder.title, childCollection.title);
        if (renameAction === "pull-rename") {
          await browser.bookmarks.update(childMapping.firefoxFolderId, {
            title: childCollection.title,
          });
        } else if (renameAction === "push-rename") {
          await updateCollection(childCollection._id, {
            title: browserFolder.title,
          });
          // Keep the shared cache honest for the recursion below.
          childCollection.title = browserFolder.title;
        }
        const syncedName = childCollection.title;
        if (!namesMatch(existingMapping.folderName, syncedName) || existingMapping.raindropCollectionName !== syncedName) {
          childMapping = {
            ...childMapping,
            folderName: syncedName,
            raindropCollectionName: syncedName,
          };
          await updateFolderMapping(existingMapping.id, {
            folderName: syncedName,
            raindropCollectionName: syncedName,
          });
        }
      } else {
        // Raindrop-only child collection → materialize as a browser folder
        const folder = await browser.bookmarks.create({
          parentId: mapping.firefoxFolderId,
          title: childCollection.title,
        });

        childMapping = {
          id: generateId(),
          firefoxFolderId: folder.id,
          raindropCollectionId: childCollection._id,
          folderName: childCollection.title,
          raindropCollectionName: childCollection.title,
          parentMappingId: mapping.id,
          depth: mapping.depth + 1,
          lastSync: 0,
        };
        await addFolderMapping(childMapping);
      }

      const subtree = await reconcileFolderTree(childMapping, collectionsCache, depth + 1, ordering);
      result.push(...subtree);
    }

    return result;
  } finally {
    setSyncing(false);
  }
}

/**
 * Entry point for the `syncFolderWithChildren` message: a thin wrapper
 * over reconcileFolderTree. The folder
 * must already be mapped; returns the child mappings of the subtree.
 */
export async function syncFolderWithChildren(firefoxFolderId: string, _raindropParentId: number | null): Promise<FolderMapping[]> {
  const mappings = await getFolderMappings();
  const rootMapping = mappings.find((m) => m.firefoxFolderId === firefoxFolderId);
  if (!rootMapping) {
    logger.warn(`syncFolderWithChildren: no mapping found for folder ${firefoxFolderId}`);
    return [];
  }

  const collectionsCache = await getAllCollections();
  const subtree = await reconcileFolderTree(rootMapping, collectionsCache);
  return subtree.filter((m) => m.id !== rootMapping.id);
}

// ==================== Full Re-sync ====================

export interface FullResyncResult {
  success: boolean;
  busy?: true;
  results: InitialSyncResult[];
  errors: string[];
}

export async function performFullResync(): Promise<FullResyncResult> {
  const results: InitialSyncResult[] = [];
  const errors: string[] = [];

  const mappings = await getFolderMappings();

  if (mappings.length === 0) {
    return { success: true, results: [], errors: ["No mappings configured"] };
  }

  // Rebuild through the global union pass, using the previous links only to
  // identify valid pairs. Acquire the reconcile lock before touching links.
  try {
    const r = await reconcileAllMappings({ rebuildLinks: true });
    if (r.busy) return { success: false, busy: true, results: [], errors: r.errors };
    results.push({
      matched: r.adopted,
      createdInRaindrop: r.createdInRaindrop,
      createdInFirefox: r.createdInBrowser,
      foldersSynced: (await getFolderMappings()).length,
      errors: r.errors,
    });
    errors.push(...r.errors);
  } catch (error) {
    errors.push(`Full resync failed: ${error}`);
  }

  await updateSettings({ lastFullSync: Date.now() });

  return {
    success: errors.length === 0,
    results,
    errors,
  };
}

// ==================== Periodic Sync Setup ====================

let syncAlarmName = "raindrop-sync-interval";

export async function setupPeriodicSync(): Promise<void> {
  const settings = await getSettings();

  if (settings.enabled && settings.syncInterval > 0) {
    // Only create alarm if it doesn't exist or the interval changed.
    // Avoids resetting the timer on every Service Worker restart in Chrome MV3.
    const existing = await browser.alarms.get(syncAlarmName);
    if (!existing || existing.periodInMinutes !== settings.syncInterval) {
      await browser.alarms.clear(syncAlarmName);
      await browser.alarms.create(syncAlarmName, {
        periodInMinutes: settings.syncInterval,
      });
      logger.info(`Periodic sync set up: every ${settings.syncInterval} minutes`);
    }
  } else {
    await browser.alarms.clear(syncAlarmName);
  }
}

export async function handleSyncAlarm(alarm: Alarms.Alarm): Promise<void> {
  if (alarm.name === syncAlarmName) {
    // Automatic path: honour the "Enable Sync" toggle. Manual
    // sync bypasses this by calling reconcileAllMappings directly.
    const settings = await getSettings();
    if (!settings.enabled) {
      logger.debug("Auto-sync disabled, skipping periodic pull");
      return;
    }
    logger.info("Periodic sync triggered");
    // One unified three-way pass — catches up both directions,
    // including deletions the real-time events missed.
    await reconcileAllMappings();
  }
}

// ==================== Status ====================

// Re-export SyncStatus for consumers that import from syncManager
export type { SyncStatus } from "../types/messages";

// Cache username to avoid API call on every popup open
let cachedUserName: string | undefined;

export function clearCachedUser(): void {
  cachedUserName = undefined;
}

export async function getSyncStatus(): Promise<SyncStatus> {
  const isAuth = await checkIsAuthenticated();
  const settings = await getSettings();
  const mappings = await getFolderMappings();
  const links = await getBookmarkLinks();
  const stats = await getSyncStats();
  const { isSyncInProgress } = await import("./bookmarkListeners");

  let userName: string | undefined;

  if (isAuth) {
    if (cachedUserName) {
      userName = cachedUserName;
    } else {
      try {
        const user = await getCurrentUser();
        cachedUserName = user.fullName;
        userName = cachedUserName;
      } catch {
        // Token may be invalid
      }
    }
  } else {
    cachedUserName = undefined;
  }

  return {
    isAuthenticated: isAuth,
    isEnabled: settings.enabled,
    isSyncing: isSyncInProgress(),
    mappingsCount: mappings.length,
    linksCount: links.length,
    lastSyncTime: stats.lastSyncTime,
    lastSyncStatus: stats.lastSyncStatus,
    userName,
  };
}
