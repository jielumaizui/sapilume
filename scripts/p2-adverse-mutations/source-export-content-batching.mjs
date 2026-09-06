export const mutations = [
  {
    name: 'export content metadata query selects the payload BLOB',
    target: 'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
    search: '        `SELECT content_id, sha256, byte_length\n         FROM se_content_objects',
    replacement: '        `SELECT content_id, sha256, byte_length, payload\n         FROM se_content_objects',
    suite: 'src/architecture/p2-context-evidence-boundaries.test.ts',
    testNamePattern: 'keeps export eligibility BLOB-free and export payload reads unique by content identity',
  },
  {
    name: 'export content metadata treats a removed payload as present',
    target: 'apps/core/src/adapters/sqlite/source-evidence-repository.ts',
    search: '         WHERE content_id IN (${placeholders(ids.length)}) AND payload IS NOT NULL',
    replacement: '         WHERE content_id IN (${placeholders(ids.length)})',
    suite: 'src/composition/export-composer.test.ts',
    testNamePattern: 'excludes a span whose content is missing identically in measure and export',
  },
  {
    name: 'export eligibility sends duplicate content identities to the metadata batch',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    search: '    const contentIds = [...new Set(candidates.flatMap((join) => (join === null ? [] : [join.contentId])))];',
    replacement: '    const contentIds = candidates.flatMap((join) => (join === null ? [] : [join.contentId]));',
    suite: 'src/adapters/sqlite/global-source-evidence.test.ts',
    testNamePattern: 'measures export eligibility without BLOB reads and loads each selected content once',
  },
  {
    name: 'export measure reads every selected payload BLOB',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    search:
      '    const selection = this.selectExportEvidenceSpans(input.refs);\n' +
      '    let quoteBytes = 0;\n' +
      '    for (const join of selection.joins) {\n' +
      '      quoteBytes += join.endUtf8Byte - join.startUtf8Byte;',
    replacement:
      '    const selection = this.selectExportEvidenceSpans(input.refs);\n' +
      '    let quoteBytes = 0;\n' +
      '    for (const join of selection.joins) {\n' +
      '      this.repository.readContentObject(join.contentId);\n' +
      '      quoteBytes += join.endUtf8Byte - join.startUtf8Byte;',
    suite: 'src/adapters/sqlite/global-source-evidence.test.ts',
    testNamePattern: 'measures export eligibility without BLOB reads and loads each selected content once',
  },
  {
    name: 'export reloads the same payload for every selected span',
    target: 'apps/core/src/modules/source-evidence/source-evidence.ts',
    search: '      if (!contents.has(join.contentId)) contents.set(join.contentId, this.repository.readContentObject(join.contentId));',
    replacement: '      contents.set(join.contentId, this.repository.readContentObject(join.contentId));',
    suite: 'src/adapters/sqlite/global-source-evidence.test.ts',
    testNamePattern: 'measures export eligibility without BLOB reads and loads each selected content once',
  },
];
