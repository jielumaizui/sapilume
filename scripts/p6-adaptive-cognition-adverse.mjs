import { runP2SourceAdverseMutationGate } from './p2-adverse-mutation-runner.mjs';

runP2SourceAdverseMutationGate([
  {
    name: 'P6_M08_CONTEXT_QUERY_PREFIX_ONLY',
    target: 'apps/core/src/modules/context/context.ts',
    search: 'let taskQuery = buildTaskQuery(request.taskText);',
    replacement: 'let taskQuery = buildTaskQuery(request.taskText.slice(0, 1200));',
    suite: 'src/modules/context/global-context.test.ts',
    testNamePattern: 'normalizes long task and cwd tokens',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M08_CONTEXT_BODY_LOSES_NEGATION',
    target: 'apps/core/src/modules/context/context-selection-renderer.ts',
    search: '${candidate.statement}\\n`;',
    replacement: "${candidate.statement.replace(/不要/gu, '')}\\n`;",
    suite: 'src/modules/context/context-selection-renderer.test.ts',
    testNamePattern: 'delivers negation, conditions, time',
    failurePattern: /Tests\s+1 failed/u,
  },
  {
    name: 'P6_M08_AGENT_BODY_LOSES_COUNTEREVIDENCE',
    target: 'apps/core/src/modules/action/analysis-result.ts',
    search: '`Counterevidence: ${canonicalJsonScj1(result.counterEvidence)}`',
    replacement: '`Counterevidence: ${canonicalJsonScj1([])}`',
    suite: 'src/modules/action/analysis-result.test.ts',
    testNamePattern: 'delivers the same exact negation, time, counterevidence',
    failurePattern: /Tests\s+1 failed/u,
  },
]);
