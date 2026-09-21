export const mutations = [
  {
    name: 'deleted Source quote slicing ignores lifecycle and deletion barrier',
    target: 'apps/core/src/modules/source-evidence/source-evidence-span-view.ts',
    search: "  const readable = join.lifecycleState === 'ACTIVE' && content !== null && barrier === null;",
    replacement: '  const readable = content !== null;',
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
    testNamePattern: 'resumes durable physical Source cleanup after an owner restart',
  },
  {
    name: 'deleted Source quote slicing bypasses its readable decision',
    target: 'apps/core/src/modules/source-evidence/source-evidence-span-view.ts',
    search: '  if (readable) {\n    const bytes = content.payload.subarray(join.startUtf8Byte, join.endUtf8Byte);',
    replacement: '  if (content !== null) {\n    const bytes = content.payload.subarray(join.startUtf8Byte, join.endUtf8Byte);',
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
    testNamePattern: 'resumes durable physical Source cleanup after an owner restart',
  },
  {
    name: 'file distillation reads a Source behind its committed deletion barrier',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    search:
      '    const source = this.repository.findSourceById(revision.sourceId);\n' +
      "    if (source?.lifecycleState !== 'ACTIVE' || this.deletionBarriers.deletionBarrierFor('source', revision.sourceId) !== null) return null;",
    replacement: '',
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
    testNamePattern: 'resumes durable physical Source cleanup after an owner restart',
  },
  {
    name: 'paragraph materialization reads a Source behind its committed deletion barrier',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    search:
      '      const source = revision === null ? null : this.repository.findSourceById(revision.sourceId);\n' +
      "      if (source?.lifecycleState !== 'ACTIVE' || this.deletionBarriers.deletionBarrierFor('source', source.sourceId) !== null) return [];",
    replacement: '',
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
    testNamePattern: 'resumes durable physical Source cleanup after an owner restart',
  },
  {
    name: 'Source detail route bypasses the canonical span quote owner',
    target: 'apps/core/src/adapters/loopback-http/sources-routes.ts',
    search: '        quote: span.quote,',
    replacement: "        quote: options.sourceEvidence['repository'].readContentObject(span.evidenceSpanId),",
    suite: 'src/architecture/p2-context-evidence-boundaries.test.ts',
    testNamePattern: 'keeps committed Source deletion barriers ahead of every content read',
  },
];
