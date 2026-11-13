import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8');
}

describe('shared Agent history presentation boundary', () => {
  it('offers history permission and discovery from provider descriptors without an Agent literal', () => {
    const dataUsePanel = source('../data-use/DataUsePanel.tsx');
    const sourcesPage = source('../../pages/SourcesPage.tsx');
    expect(dataUsePanel).not.toMatch(/agentType\s*={2,3}\s*['"]codex['"]/u);
    expect(sourcesPage).not.toMatch(/agentType\s*={2,3}\s*['"]codex['"]/u);
  });

  it('loads only the selected session and virtualizes its range denominator', () => {
    const panel = source('../conversation-history/ConversationHistoryPanel.tsx');
    expect(panel).toContain('<VirtualWindow');
    expect(panel).toContain('state={selectedStream}');
    expect(panel).toContain('totalCount={state.totalRanges}');
    expect(panel).toContain('viewportHeight={576}');
    expect(panel).toContain('const selectStream = async');
    expect(panel).not.toContain('Promise.all(listed.map');
  });
});
