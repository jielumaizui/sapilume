export const mutations = [
  {
    name: 'P5 automatic checkpoint cannot claim a planned public query before exact approval',
    target: 'apps/core/src/adapters/sqlite/cognition-external-evidence-plan-store.ts',
    search: "        candidate === null ? 'NO_MATERIAL_EVIDENCE_CHANGE' : 'PUBLIC_QUERY_APPROVAL_REQUIRED',",
    replacement: "        candidate === null ? 'NO_MATERIAL_EVIDENCE_CHANGE' : 'SEARCH_PLANNED',",
    suite: 'src/adapters/sqlite/judgment-feedback.integration.test.ts',
    testNamePattern: 'requires an exact rendered Pack for deictic feedback',
    compiled: true,
  },
  {
    name: 'P5 public query rejects private path and token content before protected persistence',
    target: 'apps/core/src/modules/cognition/external-evidence-query-plan.ts',
    search: "  if (sensitive.some((pattern) => pattern.test(question))) throw new Error('QUERY_REDACTION_REQUIRED');",
    replacement: "  if (sensitive.every((pattern) => pattern.test(question))) throw new Error('QUERY_REDACTION_REQUIRED');",
    suite: 'src/adapters/sqlite/judgment-feedback.integration.test.ts',
    testNamePattern: 'requires an exact rendered Pack for deictic feedback',
    compiled: true,
  },
];
