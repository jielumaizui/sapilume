export const mutations = [
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows OpenClaw public session list retains the admitted deadline',
          target: 'apps/core/src/adapters/openclaw/openclaw-native-history-source.ts',
          search:
            "    assertOpenClawHistoryLive(input);\n    if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('OPENCLAW_SESSION_LIST_TOO_LARGE');",
          replacement: "    if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) throw new Error('OPENCLAW_SESSION_LIST_TOO_LARGE');",
          suite: 'src/adapters/openclaw/openclaw-native-history-source.test.ts',
          testNamePattern: 'passes the caller deadline through both native reads',
        },
        {
          name: 'Windows OpenClaw final text work cannot publish expired history',
          target: 'apps/core/src/adapters/openclaw/openclaw-conversation-history-reader.ts',
          search: '  if (openClawPublicConfigPlatform()) assertOpenClawHistoryLive(control);\n  return turns;',
          replacement: '  return turns;',
          suite: 'src/adapters/openclaw/openclaw-conversation-history-reader.test.ts',
          testNamePattern: 'rejects expiry during final visible-text work before publishing turns',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows CLI session discovery rejects cancelled registration feedback',
          target: 'apps/core/src/adapters/agent-connector/native-history-integration.ts',
          search: 'const sessions = input.readerCancellationSettlementMs === undefined',
          replacement: 'const sessions = true',
          suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
          testNamePattern: 'settles Windows .* session discovery before accepting',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Windows history cancellation waits for its admitted call to settle',
          target: 'apps/core/src/modules/source-evidence/source-conversation-history-reader.ts',
          search: '      if (cancellationSettlementMs === undefined || !controller.signal.aborted) throw error;',
          replacement: '      throw error;',
          suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
          testNamePattern: 'settles Windows .* cancellation without persisting',
        },
        {
          name: 'Windows history cancellation preserves the cleanup failure chain',
          target: 'apps/core/src/modules/source-evidence/source-conversation-history-reader.ts',
          search: "throw new AggregateError([interruption, failure], 'HISTORY_READER_CANCELLATION_FAILED');",
          replacement: 'throw interruption;',
          suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
          testNamePattern: 'settles Windows .* cancellation without persisting cleanup-failure',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'OpenClaw transcript header must match the index-selected session',
          target: 'apps/core/src/adapters/openclaw/openclaw-conversation-history-reader.ts',
          search: '!header.success || header.data.id !== transcriptSessionId',
          replacement: '!header.success',
          suite: 'src/adapters/openclaw/openclaw-conversation-history-reader.test.ts',
          testNamePattern: 'rejects a header outside the indexed version 3/4 session',
        },
        {
          name: 'OpenClaw native root entries accept a null parent',
          target: 'apps/core/src/adapters/openclaw/openclaw-conversation-history-reader.ts',
          search: 'parentId: z.string().min(1).max(4_096).nullable(),',
          replacement: 'parentId: z.string().min(1).max(4_096),',
          suite: 'src/adapters/openclaw/openclaw-native-history-source.test.ts',
          testNamePattern: 'reads the exact public SDK transcript',
        },
        {
          name: 'OpenClaw ISO timestamps retain exact event milliseconds',
          target: 'apps/core/src/adapters/openclaw/openclaw-conversation-history-reader.ts',
          search: 'occurredAtMs: user.timestamp,',
          replacement: 'occurredAtMs: null,',
          suite: 'src/adapters/openclaw/openclaw-native-history-source.test.ts',
          testNamePattern: 'reads the exact public SDK transcript',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Cline rejects path-shaped live session identities before reading',
          target: 'apps/core/src/adapters/cline/cline-native-history-source.ts',
          search: '    assertSessionId(input.nativeSessionId);',
          replacement: '    void input.nativeSessionId;',
          suite: 'src/adapters/cline/cline-native-history-source.test.ts',
          testNamePattern: 'blocks live-observed session|rejects session path',
        },
      ]
    : []),
  ...(process.platform === 'win32'
    ? [
        {
          name: 'Codex thread history rejects a malformed text body',
          target: 'apps/core/src/adapters/codex/codex-native-history-source.ts',
          search: "      const parsed = textInputSchema.safeParse(part);\n      if (!parsed.success) throw new Error('CODEX_THREAD_READ_INVALID');",
          replacement: '      const parsed = textInputSchema.safeParse(part);\n      if (!parsed.success) return [];',
          suite: 'src/adapters/codex/codex-native-history-source.test.ts',
          testNamePattern: 'rejects malformed known thread messages without rollout fallback',
        },
        {
          name: 'Codex thread history rejects malformed known user messages',
          target: 'apps/core/src/adapters/codex/codex-native-history-source.ts',
          search: "    const parsed = userMessageSchema.safeParse(item);\n    if (!parsed.success) throw new Error('CODEX_THREAD_READ_INVALID');",
          replacement: '    const parsed = userMessageSchema.safeParse(item);\n    if (!parsed.success) return [];',
          suite: 'src/adapters/codex/codex-native-history-source.test.ts',
          testNamePattern: 'rejects malformed known thread messages without rollout fallback',
        },
        {
          name: 'Codex thread history rejects malformed known assistant messages',
          target: 'apps/core/src/adapters/codex/codex-native-history-source.ts',
          search: "    const parsed = agentMessageSchema.safeParse(item);\n    if (!parsed.success) throw new Error('CODEX_THREAD_READ_INVALID');",
          replacement: '    const parsed = agentMessageSchema.safeParse(item);\n    if (!parsed.success) return [];',
          suite: 'src/adapters/codex/codex-native-history-source.test.ts',
          testNamePattern: 'rejects malformed known thread messages without rollout fallback',
        },
        {
          name: 'Codex rollout history rejects malformed known messages',
          target: 'apps/core/src/adapters/codex/codex-rollout-history-source.ts',
          search: "        if (!message.success) throw new Error('CODEX_ROLLOUT_SCHEMA_INVALID');",
          replacement: '        if (!message.success) continue;',
          suite: 'src/adapters/codex/codex-rollout-history-source.test.ts',
          testNamePattern: 'rejects malformed known rollout messages despite adjacent valid text',
        },
        {
          name: 'Codex rollout history rejects a missing text body',
          target: 'apps/core/src/adapters/codex/codex-rollout-history-source.ts',
          search: 'message.data.content.some((part) => part.type === expectedType && part.text === undefined)',
          replacement: 'false',
          suite: 'src/adapters/codex/codex-rollout-history-source.test.ts',
          testNamePattern: 'rejects malformed known rollout messages despite adjacent valid text',
        },
        {
          name: 'Windows Claude transcript rejects non-adjacent duplicate turns',
          target: 'apps/core/src/adapters/claude-code/claude-code-native-history-source.ts',
          search: "    if (ids.has(key)) throw new Error('CLAUDE_CODE_TRANSCRIPT_DUPLICATE_ENTRY_ID');",
          replacement: "    if (false) throw new Error('CLAUDE_CODE_TRANSCRIPT_DUPLICATE_ENTRY_ID');",
          suite: 'src/adapters/claude-code/claude-code-native-history-source.test.ts',
          testNamePattern: 'rejects a repeated turn from position',
        },
      ]
    : []),
  {
    name: 'History discovery freezes the exact grant generation',
    target: 'apps/core/src/modules/source-evidence/source-conversation-history.ts',
    search: '      if (!recheck.granted || recheck.generation !== permission.generation) {',
    replacement: '      if (!recheck.granted) {',
    suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
    expectedFailureTestPattern: 'commits no discovery facts when the exact grant generation changes in flight',
  },
  {
    name: 'History import keeps the operation authorization generation frozen',
    target: 'apps/core/src/modules/source-evidence/source-conversation-history.ts',
    search: '      return check.granted && check.generation === operation.authorizationGeneration;',
    replacement: '      return check.granted && check.generation !== null;',
    suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
    expectedFailureTestPattern:
      'revokes before reading when the operation grant generation no longer matches|ends REVOKED when the operation grant moves mid-import',
  },
  {
    name: 'History import rejects same-size content drift',
    target: 'apps/core/src/modules/source-evidence/source-conversation-history.ts',
    search: '        contentCut.contentSha256 !== range.contentSha256 ||',
    replacement: '        false ||',
    suite: 'src/modules/source-evidence/source-conversation-history.test.ts',
    expectedFailureTestPattern: 'imports nothing when any selected range drifts from the admitted content cut',
  },
  {
    name: 'Codex thread listing remains state-database-only',
    target: 'apps/core/src/adapters/codex/codex-app-server-client.ts',
    search: '            useStateDbOnly: true,',
    replacement: '            useStateDbOnly: false,',
    suite: 'src/adapters/codex/codex-app-server-thread-client.test.ts',
    expectedFailureTestPattern: 'pages active and archived CLI threads in one initialized child',
  },
  {
    name: 'Codex native session listing unions official rollout roots',
    target: 'apps/core/src/adapters/codex/codex-native-history-source.ts',
    search: '      rolloutSessions = await this.rollout.listSessions(input);',
    replacement: '      rolloutSessions = [];',
    suite: 'src/adapters/codex/codex-native-history-source.test.ts',
    expectedFailureTestPattern:
      'unions app-server state rows with official rollout roots and prefers app metadata|uses rollout enumeration when app-server listing is explicitly unavailable',
  },
  {
    name: 'Codex rollout inventory keeps its parent directory identity',
    target: 'apps/core/src/adapters/codex/codex-rollout-history-source.ts',
    search: '    if (!settled.isDirectory() || !sameFile(before, settled)) {',
    replacement: '    if (false) {',
    suite: 'src/adapters/codex/codex-rollout-history-source.test.ts',
    expectedFailureTestPattern: 'rejects a rollout root replaced while its enumerated entries are being pinned',
  },
  {
    name: 'History permission UI stays descriptor-driven',
    target: 'apps/control-center/src/features/data-use/DataUsePanel.tsx',
    search: '                    agents.map((agent) => {',
    replacement: "                    agents.filter((agent) => agent.agentType === 'codex').map((agent) => {",
    package: '@sapilume/control-center',
    suite: 'src/features/agents/agent-neutral-history-boundary.test.ts',
    expectedFailureTestPattern: 'offers history permission and discovery from provider descriptors without an Agent literal',
  },
  {
    name: 'History discovery UI stays descriptor-driven',
    target: 'apps/control-center/src/pages/SourcesPage.tsx',
    search: '          .filter(hasAgentProvider)\n          .map((agent) => ({',
    replacement: "          .filter(hasAgentProvider)\n          .filter((agent) => agent.agentType === 'codex')\n          .map((agent) => ({",
    package: '@sapilume/control-center',
    suite: 'src/features/agents/agent-neutral-history-boundary.test.ts',
    expectedFailureTestPattern: 'offers history permission and discovery from provider descriptors without an Agent literal',
  },
  {
    name: 'History range UI static contract retains a bounded viewport',
    target: 'apps/control-center/src/features/conversation-history/ConversationHistoryPanel.tsx',
    search: '              viewportHeight={576}',
    replacement: '              viewportHeight={144 * selectedStream.ranges.length}',
    package: '@sapilume/control-center',
    suite: 'src/features/agents/agent-neutral-history-boundary.test.ts',
    expectedFailureTestPattern: 'loads only the selected session and virtualizes its range denominator',
  },
];
