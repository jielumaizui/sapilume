export const mutations = [
  {
    name: 'P5 M01 handoff cannot masquerade as renderer confirmation',
    compiled: true,
    target: 'apps/core/src/adapters/sqlite/context-repository-explanation.ts',
    search: '        renderConfirmed: rendered !== undefined,',
    replacement: '        renderConfirmed: handoffReported || rendered !== undefined,',
    suite: 'src/modules/context/global-context.test.ts',
    testNamePattern: 'uses the same bounded Pack for an explicit choice',
  },
  {
    name: 'P5 M02 contested second standard cannot bypass the challenge floor',
    compiled: true,
    target: 'apps/core/src/modules/context/decision-support-selection.ts',
    search: '    if (views.some((view) => view.projection.contested && !challenges.some((item) => item.targetRevisionId === view.revisionId))) return null;',
    replacement: '    if (false) return null;',
    suite: 'src/modules/context/decision-support-selection.test.ts',
    testNamePattern: 'does not let an unchallenged contested second rule',
  },
  {
    name: 'P5 M14 soft deadline cannot fail the ordinary Context Pack',
    compiled: true,
    target: 'apps/core/src/modules/context/context.ts',
    search: '    let selected = ordinarySelection;',
    replacement: "    if (decisionReason === 'P5_UNAVAILABLE') throw new ContextDeadlineExceeded();\n    let selected = ordinarySelection;",
    suite: 'src/modules/context/global-context.test.ts',
    testNamePattern: 'keeps ordinary Context when the P5 work reaches its soft deadline',
  },
];
