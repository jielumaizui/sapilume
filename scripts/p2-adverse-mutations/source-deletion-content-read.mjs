export const mutations = [
  {
    name: 'deleted Source quote slicing ignores lifecycle and deletion barrier',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    // Exact reads and Source detail share the excerpt path. Bypass its admission
    // and the final view's repeated guard to preserve this behavioral fault.
    search: `      if (available && join.lifecycleState === 'ACTIVE' && entry.content !== null && barrier === null) {
        // Corrupt scalar payloads retain the original readable-content error.
        if (!Array.isArray(entry.content.payload.quotes)) throw new TypeError('content.payload.subarray is not a function');
        quote = entry.content.payload.quotes[index]!;
      }
      return evidenceSpanViewFromQuote(join, quote, barrier);`,
    replacement: `      if (available && entry.content !== null) {
        // Corrupt scalar payloads retain the original readable-content error.
        if (!Array.isArray(entry.content.payload.quotes)) throw new TypeError('content.payload.subarray is not a function');
        quote = entry.content.payload.quotes[index]!;
      }
      return evidenceSpanViewFromQuote({ ...join, lifecycleState: 'ACTIVE' }, quote, (void barrier, null));`,
    suite: 'src/adapters/sqlite/global-data-lifecycle.test.ts',
    testNamePattern: 'resumes durable physical Source cleanup after an owner restart',
  },
  {
    name: 'deleted Source quote slicing bypasses its readable decision',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    // Keep the real eligibility result, but leak the retained excerpt as quote.
    search: '      return evidenceSpanViewFromQuote(join, quote, barrier);',
    replacement: `      return {
        ...evidenceSpanViewFromQuote(join, quote, barrier),
        quote: entry.content === null ? '' : entry.content.payload.quotes[index]!.toString('utf8'),
      };`,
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
