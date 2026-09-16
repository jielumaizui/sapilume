import { describe, expect, it } from 'vitest';
import { dataUseGrantCovers, exactDataUseScope, GrantDataUseCommandSchema } from './data-lifecycle-contract.js';

describe('Evolution analysis DataLifecycle boundary', () => {
  const useKind = 'EVOLUTION_ANALYSIS';
  const userId = 'user-1';
  const programme = 'programme-1';

  it('requires an exact programme while Source and Agent ranges are explicit choices', () => {
    const exact = exactDataUseScope({ operation: programme, source: 'source-1', agent: 'agent-1' });
    expect(GrantDataUseCommandSchema.safeParse({ useKind, userId, scope: exact }).success).toBe(true);
    expect(GrantDataUseCommandSchema.safeParse({ useKind, userId, scope: exactDataUseScope({ source: 'source-1' }) }).success).toBe(false);
    expect(GrantDataUseCommandSchema.safeParse({ useKind, userId, scope: exactDataUseScope({ operation: programme, modelRole: 'LLM' }) }).success).toBe(false);
  });

  it('does not carry one programme grant into another programme or a wider Source', () => {
    const grant = exactDataUseScope({ operation: programme, source: 'source-1', agent: 'agent-1' });
    expect(dataUseGrantCovers(useKind, grant, exactDataUseScope({ operation: programme, source: 'source-1', agent: 'agent-1' }))).toBe(true);
    expect(dataUseGrantCovers(useKind, grant, exactDataUseScope({ operation: 'programme-2', source: 'source-1', agent: 'agent-1' }))).toBe(false);
    expect(dataUseGrantCovers(useKind, grant, exactDataUseScope({ operation: programme, source: 'source-2', agent: 'agent-1' }))).toBe(false);
    expect(dataUseGrantCovers(useKind, exactDataUseScope({}), exactDataUseScope({ operation: programme, source: 'source-1' }))).toBe(false);
  });
});
