// Honest "Sync Now" summary from the triggerSync result — real counts, not a
// blanket "completed successfully" that lies when nothing happened (task 007).
export function summarizeSync(data: unknown): string {
  const d = (data ?? {}) as {
    skipped?: boolean;
    push?: { created?: number; updated?: number; deleted?: number; errors?: string[] };
    pull?: { created?: number; updated?: number; deleted?: number; errors?: string[] };
  };
  if (d.skipped) {
    return 'Sync did not run — another sync pass is still in progress. Try again in a few minutes.';
  }
  const push = d.push ?? {};
  const pull = d.pull ?? {};
  const pulled = pull.created ?? 0;
  const pushed = push.created ?? 0;
  const updated = (push.updated ?? 0) + (pull.updated ?? 0);
  // push.deleted = browser deletions propagated to Raindrop;
  // pull.deleted = raindrop deletions propagated to the browser.
  const removed = (push.deleted ?? 0) + (pull.deleted ?? 0);
  const errors = [...(push.errors ?? []), ...(pull.errors ?? [])];

  const parts: string[] = [];
  if (pulled) parts.push(`↓ ${pulled} pulled`);
  if (pushed) parts.push(`↑ ${pushed} pushed`);
  if (updated) parts.push(`${updated} updated`);
  if (removed) parts.push(`${removed} removed`);

  const summary = parts.length
    ? `Sync complete — ${parts.join(', ')}.`
    : 'Already up to date — nothing to sync.';

  return errors.length
    ? `${summary}\n\n${errors.length} error(s):\n${errors.slice(0, 10).join('\n')}`
    : summary;
}

export function summarizeFullResync(skipped: boolean | undefined): string {
  return skipped
    ? 'Full resync did not run — another sync pass is still in progress. Try again in a few minutes.'
    : 'Full resync completed successfully.';
}

export function fullResyncToast(result: { skipped?: boolean; errors?: string[] } | undefined): {
  message: string;
  isError: boolean;
} {
  const errors = result?.errors ?? [];
  if (errors.length > 0) {
    return {
      message: `Full resync failed: ${errors.slice(0, 10).join('; ')}`,
      isError: true,
    };
  }
  return { message: summarizeFullResync(result?.skipped), isError: false };
}
