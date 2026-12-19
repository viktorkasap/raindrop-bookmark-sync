import { describe, it, expect } from 'vitest';
import { summarizeSync, summarizeFullResync } from './syncSummary';

describe('summarizeSync', () => {
  it('reports a skipped pass instead of claiming success', () => {
    expect(
      summarizeSync({
        skipped: true,
        push: { created: 0, updated: 0, deleted: 0, errors: [] },
        pull: { created: 0, updated: 0, deleted: 0, errors: [] },
      })
    ).toBe('Sync did not run — another sync pass is still in progress. Try again in a few minutes.');
  });

  it('reports real counts when the pass ran', () => {
    expect(
      summarizeSync({
        skipped: false,
        push: { created: 2, updated: 1, deleted: 0, errors: [] },
        pull: { created: 1, updated: 0, deleted: 3, errors: [] },
      })
    ).toBe('Sync complete — ↓ 1 pulled, ↑ 2 pushed, 1 updated, 3 removed.');
  });

  it('says nothing to sync when the pass ran clean with zero counts', () => {
    expect(summarizeSync({ skipped: false, push: {}, pull: {} })).toBe(
      'Already up to date — nothing to sync.'
    );
  });

  it('appends errors after the summary', () => {
    expect(summarizeSync({ skipped: false, push: { errors: ['boom'] }, pull: {} })).toContain(
      '1 error(s):\nboom'
    );
  });
});

describe('summarizeFullResync', () => {
  it('reports a skipped full resync instead of success', () => {
    expect(summarizeFullResync(true)).toBe(
      'Full resync did not run — another sync pass is still in progress. Try again in a few minutes.'
    );
  });

  it('reports success when the full resync ran', () => {
    expect(summarizeFullResync(false)).toBe('Full resync completed successfully.');
  });
});
