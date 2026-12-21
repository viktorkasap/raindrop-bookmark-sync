// Sync Manager - Core synchronization logic

import { FolderMapping, BookmarkLink, SentVersion, SentCreation, SyncErrorEntry, SyncErrorType } from "../types/storage";
import { SyncStatus } from "../types/messages";
import { Raindrop, Collection, MAX_RAINDROPS_PER_REQUEST } from "../types/raindrop";
import {
  getSettings,
  updateSettings,
  getFolderMappings,
  readFolderMappings,
  addFolderMapping,
  updateFolderMapping,
  removeFolderMapping,
  getBookmarkLinks,
  clearLinksAndSentCreations,
  addBookmarkLink,
  updateBookmarkLink,
  removeBookmarkLink,
  getSentCreations,
  readBookmarkLinks,
  addSentCreations,
  removeSentCreations,
  updateSyncStats,
  getSyncStats,
  setSyncErrors,
  isAuthenticated as checkIsAuthenticated,
  withStorageLock,
  type WriteCheck,
} from "./storage";
import {
  getAllCollections,
  getAllRaindropsInCollection,
  createRaindrops,
  createCollection,
  updateCollection,
  updateRaindrop,
  deleteRaindrop,
  deleteCollection,
  getCollection,
  getRaindrop,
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
  urlsMatch,
  isValidSyncUrl,
} from "../utils/hash";
import { isBookmarkNode, isFolderNode } from "../utils/bookmarkNode";
import { namesMatch, decideBookmarkAction, decideRenameAction, type BookmarkSnapshot } from "./reconcile";
import { getChildCollectionsOf } from "../utils/collections";

// ==================== Initial Sync ====================

export interface InitialSyncResult {
  matched: number;
  createdInRaindrop: number;
  createdInFirefox: number;
  foldersSynced: number;
  errors: string[];
  busy?: boolean; // another pass was running, nothing was done
}

// This is a thin wrapper over the unified three-way reconcile:
// build/refresh the folder↔collection subtree, then run one global reconcile
// pass. With no baseline (fresh mapping) the engine unions both sides by
// construction, without duplicate-creation races.
export async function performInitialSync(mapping: FolderMapping): Promise<InitialSyncResult> {
  logger.info(`Starting initial sync for folder: ${mapping.folderName}`);

  // The subtree walk repeats inside the pass — accepted double work on this
  // rare path; the wrapper needs the subtree for foldersSynced.
  const result = await withReconcileLock(async (checkLock): Promise<InitialSyncResult> => {
    const subtree = await reconcileFolderTree(mapping, await getAllCollections(), 0, checkLock);
    const r = await runReconcilePass(checkLock);
    return {
      matched: r.adopted,
      createdInRaindrop: r.createdInRaindrop,
      createdInFirefox: r.createdInBrowser,
      foldersSynced: subtree.length,
      errors: r.errors,
    };
  });
  if (!result) {
    return { matched: 0, createdInRaindrop: 0, createdInFirefox: 0, foldersSynced: 0, errors: [], busy: true };
  }
  logger.info("Initial sync completed", result);
  return result;
}

// ==================== Deletion Propagation ====================

// Distinguish a genuine "bookmark does not exist" rejection from a transient
// error, so deletion catch-up can fail closed. Messages differ per
// browser: Firefox "Bookmark not found"; Chrome "Can't find bookmark for id.".
// A Raindrop API error carrying HTTP 404 — the collection or raindrop genuinely
// does not exist (deleted). apiRequest attaches `.status` to the thrown error. Used to
// confirm a deletion before acting, so an incomplete list or a
// transient/network error never triggers a destructive removal.
function isRaindropApiNotFoundError(error: unknown): boolean {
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
export async function propagateBrowserFolderDeletions(checkLock: LockCheck = async () => {}): Promise<string[]> {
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

    await checkLock();
    // Confirmed: the folder no longer exists in the browser → propagate delete.
    logger.info(
      `Folder for mapping "${mapping.folderName}" (${mapping.firefoxFolderId}) was deleted in the browser — deleting Raindrop collection ${mapping.raindropCollectionId} (cascades children; raindrops → Trash) and dropping the mapping`
    );

    let collectionGone = false;
    try {
      await deleteCollection(mapping.raindropCollectionId);
      collectionGone = true;
    } catch (error) {
      if (isRaindropApiNotFoundError(error)) {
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
export async function propagateRaindropCollectionDeletions(
  collectionsCache: Collection[],
  checkLock: LockCheck = async () => {}
): Promise<string[]> {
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
      if (!isRaindropApiNotFoundError(error)) {
        logger.warn(
          `Keeping "${mapping.folderName}" — collection ${mapping.raindropCollectionId} existence check failed (non-404), not treating as deleted`,
          error
        );
        continue;
      }
    }

    await checkLock();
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
const RECONCILE_LOCK_RENEWAL = 60 * 1000;
// A hung pass never releases its lock, so renewal stops after this many in a
// row without progress. Counted, not timed: the clock also runs while the
// computer sleeps.
const RECONCILE_LOCK_MAX_IDLE_RENEWALS = 60;

interface ReconcileLock {
  id: string;
  timestamp: number;
}

type LockCheck = () => Promise<void>;

class SyncStoppedError extends Error {
  constructor() {
    super("The sync was stopped before it finished");
  }
}

async function readReconcileLock(): Promise<ReconcileLock | undefined> {
  return (await browser.storage.local.get(RECONCILE_LOCK_KEY))[RECONCILE_LOCK_KEY] as ReconcileLock | undefined;
}

async function writeReconcileLock(id: string): Promise<void> {
  await browser.storage.local.set({ [RECONCILE_LOCK_KEY]: { id, timestamp: Date.now() } });
}

/**
 * Runs `pass` under the lock, or returns null when another pass holds it.
 *
 * The lock can be lost while the pass runs: it expired and another pass took
 * it, or Disconnect cleared the storage. `pass` must call `checkLock` before it
 * writes anything; the check throws when the lock is lost.
 */
async function withReconcileLock<T>(pass: (checkLock: LockCheck) => Promise<T>): Promise<T | null> {
  const id = generateId();
  const isHeld = async () => (await readReconcileLock())?.id === id;
  const acquired = await withStorageLock(async () => {
    const current = await readReconcileLock();
    if (current && Date.now() - current.timestamp < RECONCILE_LOCK_TIMEOUT) return false;
    await writeReconcileLock(id);
    return true;
  });
  if (!acquired) return null;

  // A timer, not an alarm: it must stop together with a killed worker, so that
  // the lock of an interrupted pass still expires.
  let idleRenewals = 0;
  const timer = setInterval(() => {
    if (++idleRenewals > RECONCILE_LOCK_MAX_IDLE_RENEWALS) return;
    withStorageLock(async () => {
      if (await isHeld()) await writeReconcileLock(id);
    }).catch((error) => logger.warn("Failed to renew the reconcile lock", error));
  }, RECONCILE_LOCK_RENEWAL);

  setSyncing(true);
  try {
    return await pass(async () => {
      if (!(await isHeld())) throw new SyncStoppedError();
      idleRenewals = 0;
    });
  } finally {
    setSyncing(false);
    clearInterval(timer);
    await withStorageLock(async () => {
      if (await isHeld()) await browser.storage.local.remove(RECONCILE_LOCK_KEY);
    });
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

/**
 * Decides from what Raindrop holds now whether the sent version arrived, and
 * returns the link with the baseline that follows from it. Anything but the
 * sent version leaves the old baseline, so a third version is a conflict.
 */
async function settleSentVersion(link: BookmarkLink, sent: SentVersion, raindropSide: BookmarkSnapshot): Promise<BookmarkLink> {
  const arrived = raindropSide.hash === sent.contentHash && raindropSide.mappingId === sent.mappingId;
  const updates: Partial<BookmarkLink> = { ...(arrived ? sent : {}), sent: undefined };
  await updateBookmarkLink(link.id, updates);
  return { ...link, ...updates };
}

function sentVersionOf(node: Bookmarks.BookmarkTreeNode, mappingId: string): SentVersion {
  return { url: node.url!, title: node.title, contentHash: computeBookmarkHash(node.url!, node.title), mappingId };
}

/**
 * Sends a write whose sent version is already saved. The version is forgotten
 * when Raindrop certainly did not carry the write out: the same version found
 * there later comes from somewhere else.
 */
async function sendOrForget<T>(send: () => Promise<T>, forget: () => Promise<unknown>): Promise<T> {
  try {
    return await send();
  } catch (error) {
    if ((error as { refused?: boolean }).refused) await forget();
    throw error;
  }
}

class MappingGoneError extends Error {}

/**
 * For a write that records a change already made in the browser: skipped once
 * Disconnect or the user removed the mapping, but not when the lock went to
 * another pass, which would otherwise find the change without its baseline.
 * A failed read lets the write go ahead.
 */
function whileMappingKept(mappingId: string): WriteCheck {
  return async () => {
    let mappings: FolderMapping[];
    try {
      mappings = await readFolderMappings();
    } catch {
      return;
    }
    if (!mappings.some((m) => m.id === mappingId)) throw new MappingGoneError();
  };
}

/**
 * Links a bookmark that now holds the raindrop's version. When the link cannot
 * be saved, the pair is kept with the sent creations, so that the next pass
 * links it with this version as the baseline; the error is thrown either way.
 * Nothing is saved once the mapping is gone.
 */
async function linkToRaindrop(firefoxId: string, raindrop: Raindrop, mappingId: string): Promise<void> {
  const contentHash = computeRaindropHash(raindrop.link, raindrop.title);
  const mappingKept = whileMappingKept(mappingId);
  try {
    await addBookmarkLink(buildLink(firefoxId, raindrop._id, raindrop.link, raindrop.title, contentHash, mappingId), mappingKept);
  } catch (error) {
    if (error instanceof MappingGoneError) return;
    await addSentCreations(
      [{ url: raindrop.link, title: raindrop.title, contentHash, mappingId, firefoxId, raindropId: raindrop._id }],
      mappingKept
    ).catch((rememberError) => {
      if (!(rememberError instanceof MappingGoneError)) logger.error("Failed to keep the pair for the next pass", rememberError);
    });
    throw error;
  }
}

/**
 * Links every bookmark whose creation was sent without an answer to the
 * raindrop found by the sent URL, with the sent version as the baseline: the
 * per-link pass then handles whatever happened to the bookmark since. A
 * creation that is not found in its collection is forgotten.
 *
 * Returns the number of linked bookmarks, the bookmarks that still wait with
 * their sent URLs, and the raindrops that still wait: no second copy of them
 * may be created.
 */
async function settleSentCreations(
  mappingIds: Set<string>,
  raindropsByMapping: Map<string, Raindrop[]>,
  unavailable: Set<string>,
  checkLock: LockCheck,
  recordError: (type: SyncErrorType, message: string) => void
): Promise<{ linked: number; waiting: Map<string, string>; waitingRaindrops: Set<number> }> {
  const waiting = new Map<string, string>();
  const waitingRaindrops = new Set<number>();
  const creations = await getSentCreations();
  if (creations.length === 0) return { linked: 0, waiting, waitingRaindrops };

  let links: BookmarkLink[];
  try {
    links = await readBookmarkLinks();
  } catch (error) {
    // Unknown which raindrops are linked: every creation waits for a later pass,
    // and no other bookmark may take a raindrop that may be its own.
    for (const sent of creations) {
      waiting.set(sent.firefoxId, sent.url);
      if (sent.raindropId !== undefined) waitingRaindrops.add(sent.raindropId);
      for (const r of raindropsByMapping.get(sent.mappingId) ?? []) {
        if (normalizeUrl(r.link) === normalizeUrl(sent.url)) waitingRaindrops.add(r._id);
      }
    }
    recordError("sync", `Failed to read the links to settle the sent bookmarks: ${error}`);
    return { linked: 0, waiting, waitingRaindrops };
  }
  const linkedFirefoxIds = new Set(links.map((l) => l.firefoxId));
  const linkedRaindropIds = new Set(links.map((l) => l.raindropId));
  const key = (mappingId: string, url: string) => `${mappingId} ${normalizeUrl(url)}`;
  const unlinkedByUrl = new Map<string, Raindrop[]>();
  for (const mappingId of new Set(creations.map((c) => c.mappingId))) {
    for (const r of raindropsByMapping.get(mappingId) ?? []) {
      if (linkedRaindropIds.has(r._id)) continue;
      const k = key(mappingId, r.link);
      const sameUrl = unlinkedByUrl.get(k);
      // Last one first, as adoption picks it: otherwise Full Resync would link
      // another of several equal raindrops, one without the later edits.
      if (sameUrl) sameUrl.unshift(r);
      else unlinkedByUrl.set(k, [r]);
    }
  }

  const matches = new Map<SentCreation, number>();
  // A pair of a removed mapping is forgotten: its link would be skipped forever.
  const isOpen = (sent: SentCreation) =>
    mappingIds.has(sent.mappingId) && !matches.has(sent) && !unavailable.has(sent.mappingId) && !linkedFirefoxIds.has(sent.firefoxId);
  // A known raindrop is linked wherever it is now: the per-link pass then
  // handles its deletion, move or edit.
  for (const sent of creations) {
    if (sent.raindropId === undefined || !isOpen(sent) || linkedRaindropIds.has(sent.raindropId)) continue;
    matches.set(sent, sent.raindropId);
    for (const sameUrl of unlinkedByUrl.values()) {
      const index = sameUrl.findIndex((r) => r._id === sent.raindropId);
      if (index !== -1) sameUrl.splice(index, 1);
    }
  }
  const match = (isMatch: (r: Raindrop, sent: SentCreation) => boolean): void => {
    for (const sent of creations) {
      if (sent.raindropId !== undefined || !isOpen(sent)) continue;
      const sameUrl = unlinkedByUrl.get(key(sent.mappingId, sent.url)) ?? [];
      const index = sameUrl.findIndex((r) => isMatch(r, sent));
      if (index !== -1) matches.set(sent, sameUrl.splice(index, 1)[0]._id);
    }
  };
  // Exact matches first: otherwise a raindrop edited in Raindrop leaves its
  // bookmark to take the raindrop of another one with the same URL.
  match((r, sent) => computeRaindropHash(r.link, r.title) === sent.contentHash);
  match(() => true);

  let linked = 0;
  const settled = new Set<string>();
  for (const sent of creations) {
    if (unavailable.has(sent.mappingId)) {
      waiting.set(sent.firefoxId, sent.url);
      if (sent.raindropId !== undefined) waitingRaindrops.add(sent.raindropId);
      continue;
    }
    const raindropId = matches.get(sent);
    if (raindropId !== undefined) {
      await checkLock();
      try {
        await addBookmarkLink(buildLink(sent.firefoxId, raindropId, sent.url, sent.title, sent.contentHash, sent.mappingId), checkLock);
        linked++;
      } catch (error) {
        if (error instanceof SyncStoppedError) throw error;
        waiting.set(sent.firefoxId, sent.url);
        waitingRaindrops.add(raindropId);
        recordError("sync", `Failed to link "${sent.title}": ${error}`);
        continue;
      }
    }
    settled.add(sent.firefoxId);
  }
  await checkLock();
  try {
    await removeSentCreations(settled, checkLock);
  } catch (error) {
    if (error instanceof SyncStoppedError) throw error;
    recordError("sync", `Failed to forget the sent bookmarks: ${error}`);
  }
  return { linked, waiting, waitingRaindrops };
}

export interface ReconcileResult {
  pushed: number; // browser→Raindrop updates/moves of linked bookmarks
  pulled: number; // Raindrop→browser updates/moves/resurrections
  createdInRaindrop: number; // no-baseline browser-only bookmarks
  createdInBrowser: number; // no-baseline raindrop-only bookmarks
  adopted: number; // URL-matched pairs linked without creating anything
  deletedInRaindrop: number;
  deletedInBrowser: number;
  errors: string[];
  busy?: boolean; // another pass was running, nothing was done
}

function emptyReconcileResult(): ReconcileResult {
  return {
    pushed: 0,
    pulled: 0,
    createdInRaindrop: 0,
    createdInBrowser: 0,
    adopted: 0,
    deletedInRaindrop: 0,
    deletedInBrowser: 0,
    errors: [],
  };
}

// NOTE: no `settings.enabled` guard here — the toggle gates only the
// AUTOMATIC triggers (periodic alarm in handleSyncAlarm, event-driven path).
// Manual "Sync Now" / "Full Resync" call this directly and must run
// regardless.
export async function reconcileAllMappings(): Promise<ReconcileResult> {
  const result = await withReconcileLock(runReconcilePass);
  if (result) return result;
  logger.debug("Reconcile already in progress (lock held), skipping");
  return { ...emptyReconcileResult(), busy: true };
}

async function runReconcilePass(checkLock: LockCheck): Promise<ReconcileResult> {
  const result = emptyReconcileResult();

  // Structured errors for the UI: same messages as result.errors,
  // plus a short `type` (which operation failed) so the Options panel can show
  // "type — message". Persisted (replace-all) at pass end, so a clean pass
  // clears them and a re-run reflects only the current state.
  const errorEntries: SyncErrorEntry[] = [];
  const recordError = (type: SyncErrorType, message: string): void => {
    result.errors.push(message);
    errorEntries.push({ type, message });
  };
  // Disconnect clears the storage under the storage lock: checked inside it,
  // the lock cannot be lost between the check and the write.
  const writeIfHeld = (write: () => Promise<unknown>): Promise<void> =>
    withStorageLock(async () => {
      await checkLock();
      await write();
    });

  try {
    // Structural passes first: folder deletions, then collection deletions.
    await propagateBrowserFolderDeletions(checkLock);
    if ((await getFolderMappings()).length === 0) {
      await writeIfHeld(() => setSyncErrors([]));
      return result;
    }

    const collectionsCache = await getAllCollections();
    await propagateRaindropCollectionDeletions(collectionsCache, checkLock);

    let treeWalkFailed = false;
    for (const root of (await getFolderMappings()).filter((m) => m.depth === 0)) {
      try {
        await reconcileFolderTree(root, collectionsCache, 0, checkLock);
      } catch (error) {
        if (error instanceof SyncStoppedError) throw error;
        treeWalkFailed = true;
        const msg = `Failed to reconcile folder tree for ${root.folderName}: ${error}`;
        recordError("folder", msg);
        logger.error(msg);
      }
    }

    const allMappings = await getFolderMappings();
    const mappingById = new Map(allMappings.map((m) => [m.id, m]));
    const existingCollectionIds = new Set(collectionsCache.map((c) => c._id));
    const mappedCollectionIds = new Set(allMappings.map((m) => m.raindropCollectionId));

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
        recordError("fetch", `Collection "${m.raindropCollectionName}" is missing from the Raindrop list. Its folder was not synced.`);
        continue;
      }
      await checkLock();
      try {
        const drops = await getAllRaindropsInCollection(m.raindropCollectionId);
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

    // One flag for both sides: an unread folder can also hide a new child
    // collection that has no mapping yet, and the other way round.
    const snapshotIncomplete = treeWalkFailed || unavailable.size > 0;

    const sentCreations = await settleSentCreations(new Set(mappingById.keys()), raindropsByMapping, unavailable, checkLock, recordError);
    result.adopted += sentCreations.linked;

    // ---- Phase 1: linked bookmarks (baseline exists) — three-way per link ----
    const allLinks = await readBookmarkLinks();
    for (const storedLink of allLinks) {
      let link = storedLink;
      if (!mappingById.has(link.mappingId) || unavailable.has(link.mappingId)) continue;
      const bLoc = browserLoc.get(link.firefoxId);
      const rLoc = raindropLoc.get(link.raindropId);
      // A side that resolved into an unavailable mapping can't be judged — skip.
      if ((bLoc && unavailable.has(bLoc.mappingId)) || (rLoc && unavailable.has(rLoc.mappingId))) {
        continue;
      }
      if (!rLoc && snapshotIncomplete) continue;

      if (!bLoc) {
        // Not under any mapped folder. Deleted, or moved out of synced scope
        // (both mean "absent"), or an unreadable state — verify fail-closed.
        try {
          await browser.bookmarks.get(link.firefoxId); // alive → departed scope → absent
          if (snapshotIncomplete) continue;
        } catch (error) {
          if (!isBookmarkNotFoundError(error)) continue; // can't verify → retry next pass
        }
      }

      if (!rLoc) {
        await checkLock();
        // Raindrops deleted while the pages are read shift the rest, so a live
        // raindrop can be absent from a read that reported no error.
        try {
          const collectionId = (await getRaindrop(link.raindropId)).collection.$id;
          if (typeof collectionId !== "number") throw new Error("the answer has no collection id");
          if (mappedCollectionIds.has(collectionId)) continue;
        } catch (error) {
          if (!isRaindropApiNotFoundError(error)) {
            recordError("fetch", `Could not check whether "${link.title}" was deleted in Raindrop: ${error}`);
            continue;
          }
        }
      }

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

      if (link.sent && raindropSnap) {
        await checkLock();
        try {
          link = await settleSentVersion(link, link.sent, raindropSnap);
        } catch (error) {
          recordError("sync", `Reconcile failed for "${link.title}": ${error}`);
          continue;
        }
      }

      const base: BookmarkSnapshot = { hash: link.contentHash, mappingId: link.mappingId };
      const action = decideBookmarkAction(base, browserSnap, raindropSnap);
      if (action === "none") continue;

      await checkLock();
      try {
        switch (action) {
          case "push-update": {
            const target = mappingById.get(bLoc!.mappingId)!;
            const updates: Record<string, unknown> = {
              link: bLoc!.node.url,
              title: titleForRaindrop(bLoc!.node.url!, bLoc!.node.title),
            };
            if (bLoc!.mappingId !== link.mappingId) {
              updates.collection = { $id: target.raindropCollectionId }; // move preserves _id
            }
            const sent = sentVersionOf(bLoc!.node, bLoc!.mappingId);
            await updateBookmarkLink(link.id, { sent });
            await sendOrForget(
              () => updateRaindrop(link.raindropId, updates),
              async () => {
                await checkLock();
                await updateBookmarkLink(link.id, { sent: undefined });
              }
            );
            await updateBookmarkLink(link.id, { ...sent, sent: undefined, lastModified: Date.now(), syncStatus: "synced" });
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
            await removeBookmarkLink(link.id, checkLock);
            result.deletedInRaindrop++;
            break;
          case "delete-in-browser":
            try {
              await browser.bookmarks.remove(link.firefoxId);
            } catch {
              // already gone
            }
            await removeBookmarkLink(link.id, checkLock);
            result.deletedInBrowser++;
            break;
          case "drop-link":
            await removeBookmarkLink(link.id, checkLock);
            break;
        }
      } catch (error) {
        if (error instanceof SyncStoppedError) throw error;
        recordError("sync", `Reconcile failed for "${link.title}": ${error}`);
      }
    }

    // ---- Phases 2+3: no baseline → union/merge, never delete ----
    const linksAfter = await readBookmarkLinks();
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
    // A raindrop with the URL of a waiting bookmark may turn out to be its own.
    for (const [firefoxId, sentUrl] of sentCreations.waiting) {
      linkedUrls.add(normalizeUrl(sentUrl));
      const url = browserLoc.get(firefoxId)?.node.url;
      if (url) linkedUrls.add(normalizeUrl(url));
    }

    for (const m of allMappings) {
      if (unavailable.has(m.id)) continue;

      const unlinkedDropByUrl = new Map<string, Raindrop>();
      for (const r of raindropsByMapping.get(m.id) ?? []) {
        if (!linkedRaindropIds.has(r._id) && !sentCreations.waitingRaindrops.has(r._id)) unlinkedDropByUrl.set(normalizeUrl(r.link), r);
      }

      // Phase 2: browser-only bookmarks → adopt by URL, else create in Raindrop.
      const toCreate: Bookmarks.BookmarkTreeNode[] = [];
      for (const node of browserByMapping.get(m.id) ?? []) {
        if (!node.url || !isValidSyncUrl(node.url) || linkedFirefoxIds.has(node.id) || sentCreations.waiting.has(node.id)) continue;
        const normalized = normalizeUrl(node.url);
        const match = unlinkedDropByUrl.get(normalized);
        if (match) {
          // Same URL on both sides → adopt: link them; Raindrop wins content.
          await checkLock();
          try {
            if (computeBookmarkHash(node.url, node.title) !== computeRaindropHash(match.link, match.title)) {
              await browser.bookmarks.update(node.id, {
                title: match.title,
                url: match.link,
              });
            }
            await linkToRaindrop(node.id, match, m.id);
            unlinkedDropByUrl.delete(normalized);
            linkedRaindropIds.add(match._id);
            linkedUrls.add(normalized);
            result.adopted++;
          } catch (error) {
            // One bad adoption must not abort the rest of the pass. Its raindrop stays
            // for the next pass: phase 3 would otherwise create a copy of the bookmark.
            if (error instanceof SyncStoppedError) throw error;
            unlinkedDropByUrl.delete(normalized);
            linkedUrls.add(normalized);
            recordError("sync", `Failed to adopt "${node.title}": ${error}`);
          }
        } else {
          toCreate.push(node);
        }
      }
      try {
        // One request at a time, to save no more sent versions than one request needs.
        for (let i = 0; i < toCreate.length; i += MAX_RAINDROPS_PER_REQUEST) {
          const batch = toCreate.slice(i, i + MAX_RAINDROPS_PER_REQUEST);
          const forgetBatch = async () => {
            await checkLock();
            await removeSentCreations(new Set(batch.map((b) => b.id)), checkLock);
          };
          await checkLock();
          await addSentCreations(
            batch.map((b) => ({ ...sentVersionOf(b, m.id), firefoxId: b.id })),
            checkLock
          );
          const created = await sendOrForget(
            () =>
              createRaindrops(
                batch.map((b) => ({
                  link: b.url!,
                  title: titleForRaindrop(b.url!, b.title),
                  collection: { $id: m.raindropCollectionId },
                }))
              ),
            forgetBatch
          );
          await checkLock();
          // Splice-match back by URL — never link the same bookmark twice.
          const remaining = [...batch];
          for (const createdDrop of created) {
            const idx = remaining.findIndex((b) => b.url && urlsMatch(b.url, createdDrop.link));
            if (idx === -1) continue;
            const [node] = remaining.splice(idx, 1);
            await addBookmarkLink(
              buildLink(
                node.id,
                createdDrop._id,
                createdDrop.link,
                createdDrop.title,
                computeBookmarkHash(createdDrop.link, createdDrop.title),
                m.id
              ),
              checkLock
            );
            linkedUrls.add(normalizeUrl(createdDrop.link));
            result.createdInRaindrop++;
          }
          // Also the ones missing from the answer: Raindrop leaves out an item it did not accept.
          await forgetBatch();
        }
      } catch (error) {
        if (error instanceof SyncStoppedError) throw error;
        recordError("create", `Bulk create in Raindrop failed for ${m.folderName}: ${error}`);
      }

      // Phase 3: raindrop-only → create in browser (URL-dedup loop-killer kept).
      for (const r of unlinkedDropByUrl.values()) {
        const normalized = normalizeUrl(r.link);
        if (linkedUrls.has(normalized)) {
          logger.debug(`Raindrop ${r._id} URL already linked, skipping duplicate`);
          continue;
        }
        await checkLock();
        try {
          const created = await browser.bookmarks.create({
            parentId: m.firefoxFolderId,
            title: r.title,
            url: r.link,
          });
          await linkToRaindrop(created.id, r, m.id);
          linkedUrls.add(normalized);
          result.createdInBrowser++;
        } catch (error) {
          if (error instanceof SyncStoppedError) throw error;
          recordError("create", `Failed to create bookmark for "${r.title}": ${error}`);
        }
      }

      await writeIfHeld(() => updateFolderMapping(m.id, { lastSync: Date.now() }));
    }

    // Persist this pass's outcome (replace-all: clean → []). A failure to WRITE
    // the results is not a sync failure — the work already happened — so log it
    // rather than let it fall into the pass-aborted catch below and get
    // mislabelled as a 'connection' error.
    await writeIfHeld(async () => {
      try {
        await setSyncErrors(errorEntries);
        await updateSyncStats({
          lastSyncTime: Date.now(),
          lastSyncStatus: result.errors.length === 0 ? "success" : "partial",
        });
      } catch (persistError) {
        logger.error("Failed to persist reconcile results", persistError);
      }
    });
    logger.info("Reconcile completed", result);
    return result;
  } catch (error) {
    // A failure that aborted the whole pass (e.g. the collection fetch threw —
    // offline / server down / bad token). Surface it in the panel as a
    // connection error so a fully-failed background pass isn't silent.
    // Without the lock the storage belongs to another pass or was cleared.
    recordError("connection", `Sync failed: ${error}`);
    await writeIfHeld(async () => {
      await setSyncErrors(errorEntries);
      await updateSyncStats({ lastSyncTime: Date.now(), lastSyncStatus: "failed" });
    });
    throw error;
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
  checkLock: LockCheck = async () => {}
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

    const browserChildren = await browser.bookmarks.getChildren(mapping.firefoxFolderId);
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

      await checkLock();
      const nameMatch = getChildCollectionsOf(mapping.raindropCollectionId, collectionsCache).find(
        (c) => !mappingByCollectionId.has(c._id) && namesMatch(c.title, subfolder.title)
      );

      const childCollection =
        nameMatch ??
        (await createCollection({
          title: subfolder.title,
          parent: { $id: mapping.raindropCollectionId },
        }));
      await checkLock();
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

    for (const childCollection of childCollections) {
      const existingMapping = mappingByCollectionId.get(childCollection._id);
      await checkLock();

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
          } catch (error) {
            if (!isBookmarkNotFoundError(error)) throw error;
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

      const subtree = await reconcileFolderTree(childMapping, collectionsCache, depth + 1, checkLock);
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

export async function performFullResync(): Promise<{
  success: boolean;
  results: InitialSyncResult[];
  errors: string[];
  busy?: boolean; // another pass was running, nothing was done
}> {
  const results: InitialSyncResult[] = [];
  const errors: string[] = [];

  const mappings = await getFolderMappings();

  if (mappings.length === 0) {
    return { success: true, results: [], errors: ["No mappings configured"] };
  }

  // One global pass: with the link table cleared there is no
  // baseline, so the engine unions every mapping (never deletes) and rebuilds
  // all links. Looping performInitialSync per mapping would run the same
  // global reconcile N times, attributing everything to the first mapping.
  try {
    const r = await withReconcileLock(async (checkLock) => {
      await clearLinksAndSentCreations(checkLock);
      return runReconcilePass(checkLock);
    });
    if (!r) return { success: false, results, errors, busy: true };
    results.push({
      matched: r.adopted,
      createdInRaindrop: r.createdInRaindrop,
      createdInFirefox: r.createdInBrowser,
      foldersSynced: (await getFolderMappings()).length,
      errors: r.errors,
    });
    errors.push(...r.errors);
  } catch (error) {
    if (error instanceof SyncStoppedError) throw error;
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
let cachedUserClears = 0;

export function clearCachedUser(): void {
  cachedUserName = undefined;
  cachedUserClears++;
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
        const clearsBefore = cachedUserClears;
        const user = await getCurrentUser();
        userName = user.fullName;
        // After a clear this name may belong to the previous account.
        if (clearsBefore === cachedUserClears) cachedUserName = userName;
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
