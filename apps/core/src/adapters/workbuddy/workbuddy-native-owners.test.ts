import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as nativeFiles from '@sapilume/agent-connector-bridge/workbuddy-transcript-files';
import { WorkBuddyInstaller } from './workbuddy-installation.js';
import { WorkBuddyConversationHistoryReader, WorkBuddyNativeHistorySource } from './workbuddy-history.js';
import { NativeWorkBuddyInstallationProbe } from './workbuddy-probe.js';

const roots: string[] = [];
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
function root() {
  const path = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-owners-'));
  roots.push(path);
  return path;
}
const id = 'b65d7bf4-a68f-4a55-bc9b-c733a7b9600d';
const budget = () => ({ signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 });
const original = 'original\n  空格\r\n尾行\n';
function nativeRows(): Record<string, unknown>[] {
  return [
    {
      id: 'u',
      sessionId: 's',
      type: 'message',
      role: 'user',
      futureField: true,
      providerData: { startsNewUserRequest: true, conversationRequestId: 't' },
      content: `<system-reminder>template</system-reminder><user_query>${original}</user_query>`,
    },
    { id: 'r', parentId: 'u', sessionId: 's', type: 'reasoning', content: 'private reasoning' },
    {
      id: 'a',
      parentId: 'r',
      sessionId: 's',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      providerData: { conversationRequestId: 't' },
      content: [{ type: 'text', text: 'visible' }],
    },
    {
      id: 'c',
      logicalParentId: 'a',
      sessionId: 's',
      type: 'message',
      role: 'user',
      providerData: { isCompacted: true, isCompactInternal: true },
      content: 'not user',
    },
  ];
}
function transcript(profile: string, rows = nativeRows()) {
  const dir = join(profile, 'projects', 'synthetic');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 's.jsonl');
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  return path;
}

describe('WorkBuddy owned native installation', () => {
  function installer() {
    const profileRoot = root();
    return new WorkBuddyInstaller({ profileRoot, nodePath: "/synthetic space/'node", bridgeMainPath: '/synthetic/bridge.js', dataDir: '/synthetic/data' });
  }
  it('preserves foreign config, repairs only owned Hook entries, and removes only owned effects', () => {
    const own = installer();
    const settings = join(own.paths.profileRoot, 'settings.json');
    const foreign = { type: 'command', command: '/foreign/hook' };
    writeFileSync(settings, JSON.stringify({ theme: 'keep', hooks: { FutureHook: [{ hooks: [foreign] }], Stop: [{ matcher: '*', hooks: [foreign] }] } }));
    own.applyHooks();
    own.applyHooks();
    expect(own.queryHooks()).toBe('EXACT');
    const configured = JSON.parse(readFileSync(settings, 'utf8'));
    configured.hooks.Stop.at(-1).hooks.push(foreign);
    writeFileSync(settings, JSON.stringify(configured));
    expect(own.queryHooks()).toBe('PARTIAL_CONFLICT');
    const observed = own.observeHookRefresh();
    own.applyHookRefresh(observed.state);
    expect(own.queryHooks()).toBe('EXACT');
    own.applyInstallationIdentity(id);
    own.applyInstallationIdentity(id);
    expect(own.queryInstallationIdentity(id)).toBe(true);
    expect(() => own.applyInstallationIdentity('11111111-1111-1111-1111-111111111111')).toThrow('WORKBUDDY_INSTALLATION_ID_CONFLICT');
    own.removeHooks();
    own.removeInstallationIdentity(id);
    const after = JSON.parse(readFileSync(settings, 'utf8'));
    expect(after.theme).toBe('keep');
    expect(after.hooks.FutureHook).toEqual([{ hooks: [foreign] }]);
    expect(after.hooks.Stop.flatMap((entry: { hooks: unknown[] }) => entry.hooks)).toEqual([foreign, foreign]);
    expect(own.queryHooks()).toBe('ABSENT');
    expect(own.queryInstallationIdentity(id)).toBe(false);
    expect(own.command).toContain("'\\''");
  });
  it('refuses stale refresh snapshots and symlinked shared configuration', () => {
    const own = installer();
    own.applyHooks();
    const path = join(own.paths.profileRoot, 'settings.json');
    const value = JSON.parse(readFileSync(path, 'utf8'));
    value.hooks.Stop[0].hooks[0].timeout = 9;
    writeFileSync(path, JSON.stringify(value));
    const before = own.observeHookRefresh();
    value.hooks.Stop[0].hooks[0].timeout = 8;
    writeFileSync(path, JSON.stringify(value));
    expect(() => own.applyHookRefresh(before.state)).toThrow('WORKBUDDY_CONFIG_DRIFT');
    const target = join(root(), 'foreign.json');
    writeFileSync(target, '{}');
    rmSync(path);
    symlinkSync(target, path);
    expect(() => own.applyHooks()).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('{}');
  });
  it('installs MCP declarations without fabricating approval and preserves foreign servers', () => {
    const own = installer();
    const path = join(own.paths.profileRoot, 'mcp.json');
    writeFileSync(path, JSON.stringify({ future: true, mcpServers: { foreign: { command: 'foreign' } } }));
    own.applyMcp();
    expect(own.queryMcp()).toBe('EXACT');
    own.removeMcp();
    expect(own.queryMcp()).toBe('ABSENT');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ future: true, mcpServers: { foreign: { command: 'foreign' } } });
    writeFileSync(path, JSON.stringify({ mcpServers: { 'sapilume-workbuddy': { command: 'unowned' } } }));
    expect(() => own.applyMcp()).toThrow('WORKBUDDY_MCP_NAME_CONFLICT');
    expect(() => own.removeMcp()).toThrow('WORKBUDDY_MCP_NAME_CONFLICT');
  });
  it.runIf(process.platform === 'darwin')('observes a newer native bundle without a version ceiling', async () => {
    const profile = root();
    const app = root();
    mkdirSync(join(app, 'Contents'));
    writeFileSync(
      join(app, 'Contents', 'Info.plist'),
      [
        '<plist><dict><key>CFBundleIdentifier</key><string>com.tencent.workbuddy.mac</string>',
        '<key>CFBundleShortVersionString</key><string>99.0.0</string></dict></plist>',
      ].join(''),
    );
    writeFileSync(join(profile, 'sapilume-installation-id'), id);
    await expect(new NativeWorkBuddyInstallationProbe(profile, app).probeWorkBuddy()).resolves.toMatchObject({
      desktop: { version: '99.0.0', error: null },
      installationId: id,
    });
  });
});

describe('WorkBuddy exact original history', () => {
  it('pins exact range pages; excludes templates, reasoning, compaction and later appends', async () => {
    const profile = root();
    const path = transcript(profile);
    const reader = new WorkBuddyConversationHistoryReader(new WorkBuddyNativeHistorySource(profile));
    expect(await reader.listSessions(budget())).toHaveLength(1);
    const range = await reader.describeRanges({ ...budget(), nativeSessionId: 's', cursor: null, maxRanges: 10, maxBytes: 100_000 });
    expect(range.ranges).toHaveLength(1);
    expect(range.ranges[0]).toMatchObject({ nativeRangeKey: 'request:t', fidelity: 'ORIGINAL_COMPLETE' });
    writeFileSync(path, 'corrupted after snapshot\n');
    const events = await reader.readRangeEvents({
      ...budget(),
      nativeSessionId: 's',
      nativeRangeKey: 'request:t',
      cursor: null,
      maxEvents: 10,
      maxBytes: 100_000,
    });
    expect(events.events.map((event) => event.payload)).toEqual([original, 'visible']);
    await expect(
      reader.readRangeEvents({ ...budget(), nativeSessionId: 's', nativeRangeKey: 'request:other', cursor: null, maxEvents: 10, maxBytes: 100_000 }),
    ).rejects.toThrow('RANGE_UNKNOWN');
  });
  it('keeps every assistant and delegated message with exact native identity and stable causal order', async () => {
    const profile = root();
    const rows = nativeRows().slice(0, 3);
    rows.push({ ...rows[2]!, id: 'a2', parentId: 'a', content: [{ type: 'text', text: 'second\n  exact\r\n' }] });
    transcript(profile, rows);
    const dir = join(profile, 'projects', 'synthetic', 's', 'subagents');
    mkdirSync(dir, { recursive: true });
    const childRows = [
      {
        id: 'z-input',
        type: 'message',
        role: 'user',
        sessionId: 'child-session',
        providerData: { conversationRequestId: 'ct', rootRequestId: 't', agent: 'general-purpose' },
        content: [{ type: 'input_text', text: 'delegated\n input' }],
      },
      {
        id: 'a-answer',
        parentId: 'z-input',
        type: 'message',
        role: 'assistant',
        sessionId: 'child-session',
        status: 'completed',
        providerData: { conversationRequestId: 'ct', isSubAgent: true },
        content: 'child\r\n answer',
      },
    ];
    writeFileSync(join(dir, 'agent-file-id.jsonl'), childRows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const reader = new WorkBuddyConversationHistoryReader(new WorkBuddyNativeHistorySource(profile));
    await reader.listSessions(budget());
    const ranges = await reader.describeRanges({ ...budget(), nativeSessionId: 's', cursor: null, maxRanges: 10, maxBytes: 100_000 });
    expect(ranges.ranges[0]).toMatchObject({ fidelity: 'ORIGINAL_COMPLETE' });
    const page = await reader.readRangeEvents({
      ...budget(),
      nativeSessionId: 's',
      nativeRangeKey: 'request:t',
      cursor: null,
      maxEvents: 10,
      maxBytes: 100_000,
    });
    expect(page.events.map((event) => event.payload)).toEqual([original, 'visible', 'second\n  exact\r\n', 'delegated\n input', 'child\r\n answer']);
    expect(page.events.map((event) => event.nativeTurnId)).toEqual(['t', 't', 't', 't', 't']);
    expect(page.events.slice(1).map((event) => event.nativeEvent?.messageId)).toEqual(['a', 'a2', 'z-input', 'a-answer']);
    expect(page.events[3]).toMatchObject({
      eventKind: 'ASSISTANT_STOP_OBSERVED',
      nativeEvent: {
        role: 'DELEGATED_INPUT',
        sessionId: 'child-session',
        turnId: 'ct',
        parentSessionId: 's',
        parentTurnId: 't',
      },
    });
  });
  it('fails closed when an already enumerated child transcript disappears', async () => {
    const profile = root();
    transcript(profile);
    const dir = join(profile, 'projects', 'synthetic', 's', 'subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'agent-gone.jsonl'), 'synthetic enumerated leaf');
    const reader = vi.spyOn(nativeFiles, 'readWorkBuddyChildTranscript').mockImplementation(() => {
      throw Object.assign(new Error('synthetic disappeared child'), { code: 'ENOENT' });
    });
    try {
      const source = new WorkBuddyNativeHistorySource(profile);
      await expect(source.read({ ...budget(), nativeSessionId: 's' })).rejects.toMatchObject({ code: 'ENOENT' });
      expect(reader).toHaveBeenCalledOnce();
    } finally {
      reader.mockRestore();
    }
  });
  it('rejects invalid UTF8 inside otherwise valid JSON instead of manufacturing replacement characters', async () => {
    const profile = root();
    const path = transcript(profile);
    const bytes = Buffer.from(readFileSync(path));
    bytes[bytes.indexOf(Buffer.from('original'))] = 0xff;
    writeFileSync(path, bytes);
    const source = new WorkBuddyNativeHistorySource(profile);
    await expect(source.read({ ...budget(), nativeSessionId: 's' })).rejects.toMatchObject({ code: 'CONNECTOR_PATH_INVALID_UTF8' });
  });
  it('rejects corrupt UTF8, escaping symlinks, duplicate sessions and cancellation', async () => {
    const profile = root();
    const path = transcript(profile);
    const source = new WorkBuddyNativeHistorySource(profile);
    writeFileSync(path, Buffer.from([0xff, 0x0a]));
    expect(await source.listSessions(budget())).toHaveLength(1);
    await expect(source.read({ ...budget(), nativeSessionId: 's' })).rejects.toThrow();
    transcript(profile);
    const other = join(profile, 'projects', 'other');
    mkdirSync(other);
    writeFileSync(join(other, 's.jsonl'), readFileSync(path));
    await expect(source.listSessions(budget())).rejects.toThrow('WORKBUDDY_DUPLICATE_SESSION');
    rmSync(other, { recursive: true });
    rmSync(path);
    symlinkSync(join(root(), 'outside.jsonl'), path);
    expect(await source.listSessions(budget())).toEqual([]);
    const controller = new AbortController();
    controller.abort();
    await expect(source.listSessions({ ...budget(), signal: controller.signal })).rejects.toThrow('CANCELLED_OR_EXPIRED');
  });
});

it('renders the native PowerShell Hook surface without shell interpolation on Windows', () => {
  const own = new WorkBuddyInstaller(
    { profileRoot: root(), nodePath: "/synthetic space/O'Brien/$node", bridgeMainPath: '/synthetic/bridge.js', dataDir: '/synthetic/data' },
    'win32',
  );
  expect(own.command).toBe(
    "& '/synthetic space/O''Brien/$node' '/synthetic/bridge.js' '--hook' '--profile' '" + own.paths.profileRoot + "' '--data-dir' '/synthetic/data'",
  );
  expect(own.hookEntry()).toMatchObject({ hooks: [{ shell: 'powershell', command: own.command }] });
});
