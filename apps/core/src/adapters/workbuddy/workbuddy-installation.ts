import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  replaceUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import type { NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import {
  nativeRecord,
  WORKBUDDY_HOOK_EVENTS,
  WORKBUDDY_INSTALLATION_ID_FILENAME,
  WORKBUDDY_INSTALLATION_ID_PATTERN,
  WorkBuddyProtocolError,
} from '@sapilume/agent-connector-bridge/workbuddy-native';
import { canonicalJson } from '../../support/canonical-json.js';

export interface WorkBuddyInstallationPaths {
  readonly nodePath: string;
  readonly bridgeMainPath: string;
  readonly profileRoot: string;
  readonly dataDir: string;
}
function optionalFile(path: string): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, 4 * 1024 * 1024).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}
function publish(path: string, before: string | null, after: string): void {
  if (before === after) return;
  if (before === null) {
    if (!createUtf8RegularFileIfMissingOrExact(path, after)) throw new WorkBuddyProtocolError('WORKBUDDY_CONFIG_DRIFT');
  } else replaceUtf8RegularFileIfExact(path, before, after);
}
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Sole writer of owned native entries. Lifecycle journals invoke this owner. */
export class WorkBuddyInstaller {
  readonly command: string;
  constructor(
    readonly paths: WorkBuddyInstallationPaths,
    readonly platform: NodeJS.Platform = process.platform,
  ) {
    if (Object.values(paths).some((path) => !isAbsolute(path) || path.includes('\0') || path.includes('\n')))
      throw new WorkBuddyProtocolError('WORKBUDDY_INSTALL_PATH_INVALID');
    this.command = [paths.nodePath, paths.bridgeMainPath, '--hook', '--profile', paths.profileRoot, '--data-dir', paths.dataDir]
      .map((value) => (platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : quote(value)))
      .join(' ');
    if (platform === 'win32') this.command = `& ${this.command}`;
  }
  hookEntry(): unknown {
    return { hooks: [{ type: 'command', command: this.command, timeout: 10, ...(this.platform === 'win32' ? { shell: 'powershell' } : {}) }] };
  }
  hookDefinition() {
    return {
      path: join(this.paths.profileRoot, 'settings.json'),
      definitionDigest: `sha256:${createHash('sha256')
        .update(canonicalJson(Object.fromEntries(WORKBUDDY_HOOK_EVENTS.map((event) => [event, this.hookEntry()]))))
        .digest('hex')}`,
    };
  }
  private hooks(settings: Record<string, unknown>): Record<string, unknown> {
    return settings['hooks'] === undefined ? {} : nativeRecord(settings['hooks']);
  }
  private isOwned(value: unknown): boolean {
    return nativeRecord(value)['command'] === this.command;
  }
  queryHooks(): 'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT' {
    const raw = optionalFile(this.hookDefinition().path);
    if (raw === null) return 'ABSENT';
    const hooks = this.hooks(nativeRecord(JSON.parse(raw)));
    let owned = 0;
    let exactEvents = 0;
    for (const event of WORKBUDDY_HOOK_EVENTS) {
      const entries = hooks[event] ?? [];
      if (!Array.isArray(entries)) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_CONFIG_INVALID');
      let eventOwned = 0;
      let eventExact = 0;
      for (const entry of entries) {
        const commands = nativeRecord(entry)['hooks'];
        if (!Array.isArray(commands)) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_CONFIG_INVALID');
        if (commands.some((command) => this.isOwned(command))) {
          owned += 1;
          eventOwned += 1;
          if (canonicalJson(entry) === canonicalJson(this.hookEntry())) eventExact += 1;
        }
      }
      if (eventOwned === 1 && eventExact === 1) exactEvents += 1;
    }
    return exactEvents === WORKBUDDY_HOOK_EVENTS.length ? 'EXACT' : owned === 0 ? 'ABSENT' : 'PARTIAL_CONFLICT';
  }
  private renderedHooks(raw: string | null, install: boolean): string | null {
    if (!install && raw === null) return null;
    const settings = raw === null ? {} : nativeRecord(JSON.parse(raw));
    const hooks = { ...this.hooks(settings) };
    for (const event of WORKBUDDY_HOOK_EVENTS) {
      const entries = hooks[event] ?? [];
      if (!Array.isArray(entries)) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_CONFIG_INVALID');
      const retained = entries.flatMap((entry): unknown[] => {
        const group = nativeRecord(entry);
        const commands = group['hooks'];
        if (!Array.isArray(commands)) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_CONFIG_INVALID');
        const rest = commands.filter((command) => !this.isOwned(command));
        return rest.length === commands.length ? [entry] : rest.length === 0 ? [] : [{ ...group, hooks: rest }];
      });
      if (install) retained.push(this.hookEntry());
      if (retained.length === 0) delete hooks[event];
      else hooks[event] = retained;
    }
    const next = { ...settings };
    if (Object.keys(hooks).length === 0) delete next['hooks'];
    else next['hooks'] = hooks;
    return canonicalJson(next) === canonicalJson(settings) ? raw : `${JSON.stringify(next, null, 2)}\n`;
  }
  private changeHooks(install: boolean): void {
    const path = this.hookDefinition().path;
    const raw = optionalFile(path);
    const next = this.renderedHooks(raw, install);
    if (next === null || next === raw) return;
    ensureNonSymlinkDirectory(this.paths.profileRoot);
    publish(path, raw, next);
  }
  async captureHooksState(): Promise<string> {
    const before = optionalFile(this.hookDefinition().path);
    return canonicalJson({ before, after: this.renderedHooks(before, true) });
  }
  async restoreHooksState(state: string): Promise<void> {
    this.restoreConfigurationState(this.hookDefinition().path, state, (before) => this.renderedHooks(before, true));
  }
  private restoreConfigurationState(path: string, state: string, render: (before: string | null) => string | null): void {
    const snapshot = nativeRecord(JSON.parse(state));
    const before = snapshot['before'];
    const after = snapshot['after'];
    if ((before !== null && typeof before !== 'string') || typeof after !== 'string' || render(before) !== after)
      throw new WorkBuddyProtocolError('WORKBUDDY_CONFIG_PRESTATE_INVALID');
    const current = optionalFile(path);
    if (current === before) return;
    if (current !== after) throw new WorkBuddyProtocolError('WORKBUDDY_CONFIG_DRIFT');
    if (before === null) removeUtf8RegularFileIfExact(path, after);
    else replaceUtf8RegularFileIfExact(path, after, before);
  }
  applyHooks(): void {
    this.changeHooks(true);
  }
  removeHooks(): void {
    this.changeHooks(false);
  }
  observeHookRefresh() {
    const path = this.hookDefinition().path;
    const raw = optionalFile(path);
    if (raw === null) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_ABSENT');
    const hooks = this.hooks(nativeRecord(JSON.parse(raw)));
    const owned = Object.fromEntries(
      WORKBUDDY_HOOK_EVENTS.map((event) => {
        const entries = hooks[event] ?? [];
        if (!Array.isArray(entries)) throw new WorkBuddyProtocolError('WORKBUDDY_HOOK_CONFIG_INVALID');
        const selected = entries.filter((entry) => {
          const commands = nativeRecord(entry)['hooks'];
          return Array.isArray(commands) && commands.some((command) => this.isOwned(command));
        });
        return [event, selected.length === 1 ? selected[0] : selected];
      }),
    );
    const state = canonicalJson(owned);
    return { definition: { path, definitionDigest: `sha256:${createHash('sha256').update(state).digest('hex')}` }, state };
  }
  applyHookRefresh(state: unknown): void {
    if (this.queryHooks() === 'EXACT') return;
    if (state !== this.observeHookRefresh().state) throw new WorkBuddyProtocolError('WORKBUDDY_CONFIG_DRIFT');
    this.applyHooks();
  }
  installationIdentityDefinition(id: string) {
    if (!WORKBUDDY_INSTALLATION_ID_PATTERN.test(id)) throw new WorkBuddyProtocolError('WORKBUDDY_INSTALLATION_ID_INVALID');
    return { path: join(this.paths.profileRoot, WORKBUDDY_INSTALLATION_ID_FILENAME), content: `${id}\n` };
  }
  queryInstallationIdentity(id: string): boolean {
    const definition = this.installationIdentityDefinition(id);
    const current = optionalFile(definition.path);
    if (current !== null && current !== definition.content) throw new WorkBuddyProtocolError('WORKBUDDY_INSTALLATION_ID_CONFLICT');
    return current !== null;
  }
  applyInstallationIdentity(id: string): void {
    const definition = this.installationIdentityDefinition(id);
    const current = optionalFile(definition.path);
    if (current !== null && current !== definition.content) throw new WorkBuddyProtocolError('WORKBUDDY_INSTALLATION_ID_CONFLICT');
    ensureNonSymlinkDirectory(this.paths.profileRoot);
    publish(definition.path, current, definition.content);
  }
  removeInstallationIdentity(id: string, intent?: NativeUnlinkIntent): void {
    const definition = this.installationIdentityDefinition(id);
    if (this.queryInstallationIdentity(id)) removeUtf8RegularFileIfExact(definition.path, definition.content, intent);
  }
  mcpDefinition() {
    const server = {
      type: 'stdio',
      command: this.paths.nodePath,
      args: [this.paths.bridgeMainPath, '--mcp', '--profile', this.paths.profileRoot, '--data-dir', this.paths.dataDir],
    };
    return {
      path: join(this.paths.profileRoot, 'mcp.json'),
      server,
      definitionDigest: `sha256:${createHash('sha256').update(canonicalJson(server)).digest('hex')}`,
    };
  }
  queryMcp(): 'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT' {
    const definition = this.mcpDefinition();
    const raw = optionalFile(definition.path);
    const servers = raw === null ? {} : nativeRecord(nativeRecord(JSON.parse(raw))['mcpServers'] ?? {});
    const own = servers['sapilume-workbuddy'];
    if (own !== undefined) return canonicalJson(own) === canonicalJson(definition.server) ? 'EXACT' : 'PARTIAL_CONFLICT';
    return this.approvalKeys().length === 0 ? 'ABSENT' : 'PARTIAL_CONFLICT';
  }
  private renderedMcp(raw: string | null): string {
    const definition = this.mcpDefinition();
    const settings = raw === null ? {} : nativeRecord(JSON.parse(raw));
    const servers = nativeRecord(settings['mcpServers'] ?? {});
    const current = servers['sapilume-workbuddy'];
    if (current !== undefined && canonicalJson(current) !== canonicalJson(definition.server)) throw new WorkBuddyProtocolError('WORKBUDDY_MCP_NAME_CONFLICT');
    return `${JSON.stringify({ ...settings, mcpServers: { ...servers, 'sapilume-workbuddy': definition.server } }, null, 2)}\n`;
  }
  applyMcp(): void {
    const path = this.mcpDefinition().path;
    const raw = optionalFile(path);
    const next = this.renderedMcp(raw);
    ensureNonSymlinkDirectory(this.paths.profileRoot);
    // Installing a declaration does not grant trust; existing native approval remains untouched.
    publish(path, raw, next);
  }
  async captureMcpState(): Promise<string> {
    const before = optionalFile(this.mcpDefinition().path);
    return canonicalJson({ before, after: this.renderedMcp(before) });
  }
  async restoreMcpState(state: string): Promise<void> {
    this.restoreConfigurationState(this.mcpDefinition().path, state, (before) => this.renderedMcp(before));
  }
  observeMcpRefresh() {
    const definition = this.mcpDefinition();
    const raw = optionalFile(definition.path);
    const settings = raw === null ? {} : nativeRecord(JSON.parse(raw));
    const server = nativeRecord(settings['mcpServers'] ?? {})['sapilume-workbuddy'];
    if (server !== undefined) {
      const current = nativeRecord(server);
      if (current['command'] !== definition.server.command || canonicalJson(current['args']) !== canonicalJson(definition.server.args))
        throw new WorkBuddyProtocolError('WORKBUDDY_MCP_NAME_CONFLICT');
    }
    const state = canonicalJson(server ?? null);
    return { definition: { ...definition, server: server ?? null, definitionDigest: `sha256:${createHash('sha256').update(state).digest('hex')}` }, state };
  }
  applyMcpRefresh(state: unknown): void {
    if (this.queryMcp() === 'EXACT') return;
    if (state !== this.observeMcpRefresh().state) throw new WorkBuddyProtocolError('WORKBUDDY_CONFIG_DRIFT');
    const definition = this.mcpDefinition();
    const raw = optionalFile(definition.path);
    const settings = raw === null ? {} : nativeRecord(JSON.parse(raw));
    const servers = nativeRecord(settings['mcpServers'] ?? {});
    // Compare the selected owned bytes again with the bytes being replaced.
    if (state !== canonicalJson(servers['sapilume-workbuddy'] ?? null)) throw new WorkBuddyProtocolError('WORKBUDDY_CONFIG_DRIFT');
    ensureNonSymlinkDirectory(this.paths.profileRoot);
    publish(definition.path, raw, `${JSON.stringify({ ...settings, mcpServers: { ...servers, 'sapilume-workbuddy': definition.server } }, null, 2)}\n`);
  }
  private approvalKeys(): string[] {
    const raw = optionalFile(join(this.paths.profileRoot, 'mcp-approvals.json'));
    return raw === null ? [] : Object.keys(nativeRecord(JSON.parse(raw))).filter((key) => /^[0-9a-f]{64}::sapilume-workbuddy$/u.test(key));
  }
  removeMcp(): void {
    const definition = this.mcpDefinition();
    const raw = optionalFile(definition.path);
    if (raw !== null) {
      const settings = nativeRecord(JSON.parse(raw));
      const servers = { ...nativeRecord(settings['mcpServers'] ?? {}) };
      const own = servers['sapilume-workbuddy'];
      if (own !== undefined && canonicalJson(own) !== canonicalJson(definition.server)) throw new WorkBuddyProtocolError('WORKBUDDY_MCP_NAME_CONFLICT');
      if (own !== undefined) {
        delete servers['sapilume-workbuddy'];
        publish(definition.path, raw, `${JSON.stringify({ ...settings, mcpServers: servers }, null, 2)}\n`);
      }
    }
    // Remove only this adapter's reserved server approval namespace, never other servers.
    const path = join(this.paths.profileRoot, 'mcp-approvals.json');
    const trust = optionalFile(path);
    if (trust !== null) {
      const approvals = nativeRecord(JSON.parse(trust));
      const keys = Object.keys(approvals).filter((key) => /^[0-9a-f]{64}::sapilume-workbuddy$/u.test(key));
      for (const key of keys) delete approvals[key];
      if (keys.length > 0) publish(path, trust, `${JSON.stringify(approvals, null, 2)}\n`);
    }
  }
}
