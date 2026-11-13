import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DirectoryEntryRow, RetireConfirmDialog } from './DirectorySyncPanel';
import { bindingRootPathById, formatScopeBinding, SCAN_OBSERVATION_ENTRY_LIMIT, shouldCloseRetireDialog } from './directory-sync-model';

describe('directory sync panel model', () => {
  it('keeps one-entry observation reads and closes the retire dialog only on Escape', () => {
    expect(SCAN_OBSERVATION_ENTRY_LIMIT).toBe(1);
    expect(shouldCloseRetireDialog('Escape')).toBe(true);
    expect(shouldCloseRetireDialog('Enter')).toBe(false);
  });

  it('renders the binding scope as the bound root path, never the raw UUID', () => {
    const rootPaths = bindingRootPathById([{ bindingId: '9b1c2d5e-0000-4000-8000-000000000001', rootPath: '/Users/x/notes' }]);
    expect(formatScopeBinding({ mode: 'EXACT', value: '9b1c2d5e-0000-4000-8000-000000000001' }, rootPaths, 'any')).toBe('/Users/x/notes');
    // An unknown binding id falls back to the raw value (defensive honesty).
    expect(formatScopeBinding({ mode: 'EXACT', value: 'binding-unknown' }, rootPaths, 'any')).toBe('binding-unknown');
    expect(formatScopeBinding({ mode: 'ANY' }, rootPaths, 'any')).toBe('any');
  });

  it('marks the retire confirmation as a labelled alertdialog', () => {
    const markup = renderToStaticMarkup(
      <RetireConfirmDialog locale="en" titleId="retire-title" drainSourceCount={3} busy={false} onConfirm={() => undefined} onCancel={() => undefined} />,
    );
    expect(markup).toContain('role="alertdialog"');
    expect(markup).toContain('aria-labelledby="retire-title"');
    expect(markup).toContain('id="retire-title"');
    expect(markup).toContain('3');
    expect(markup).toContain('Confirm retire');
    expect(markup).toContain('Cancel');
  });

  it('keeps a long virtual-row path in its title and accessible name', () => {
    const relativePath = `${'nested/'.repeat(90)}evidence.md`;
    const markup = renderToStaticMarkup(
      <DirectoryEntryRow
        entry={{
          relativePath,
          identityQuality: 'STABLE',
          byteLength: 12,
          contentSha256: '0'.repeat(64),
          sourceId: 'source-1',
          lastOutcome: 'NEW_COMMITTED',
          lastScanGeneration: 1,
          updatedAtMs: 1,
        }}
        locale="en"
        focus={{ tabIndex: 0, onFocus: () => undefined, 'data-virtual-index': 0 }}
      />,
    );
    expect(markup).toContain(`title="${relativePath}"`);
    expect(markup).toContain(`aria-label="${relativePath} · Newly imported"`);
    expect(markup).toContain(`>${relativePath}</span>`);
  });
});
