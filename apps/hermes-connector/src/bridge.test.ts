import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES, AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH } from '@sapilume/contracts/agent-connector-contract';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { handleHermesBridgeRequest } from './bridge.js';

const roots: string[] = [];
function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-hermes-bridge-'));
  roots.push(value);
  return value;
}
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Hermes bridge request boundary', () => {
  it('rejects relative paths, unsafe native identities, and UTF-8 payloads that exceed the shared wire contract', async () => {
    const dataDir = root();
    const idPath = join(dataDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(idPath, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    await expect(
      handleHermesBridgeRequest({
        action: 'gap',
        data_dir: 'relative',
        installation_id_path: idPath,
        native_session_id: 's',
        error_code: 'BAD',
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
    await expect(
      handleHermesBridgeRequest({
        action: 'user-turn',
        data_dir: dataDir,
        installation_id_path: idPath,
        native_session_id: '-bad',
        native_turn_id: 't',
        payload: 'x',
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
    await expect(
      handleHermesBridgeRequest({
        action: 'assistant-turn',
        data_dir: dataDir,
        installation_id_path: idPath,
        native_session_id: 's',
        native_turn_id: 't',
        payload: '界'.repeat(AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES),
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
    await expect(
      handleHermesBridgeRequest({
        action: 'gap',
        data_dir: dataDir,
        installation_id_path: idPath,
        native_session_id: 'x'.repeat(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH + 1),
        error_code: 'BAD',
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
  });

  it('records only an explicit bounded gap when the host reports callback loss', async () => {
    const dataDir = root();
    mkdirSync(dataDir, { recursive: true });
    const result = await handleHermesBridgeRequest({
      action: 'gap',
      data_dir: dataDir,
      installation_id_path: join(dataDir, HERMES_INSTALLATION_ID_FILENAME),
      native_session_id: 'native-session-1',
      error_code: 'HERMES_PENDING_TURN_CAPACITY_REACHED',
    });
    expect(result).toEqual({ ok: true });
    const diagnostic = readFileSync(join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME), 'utf8');
    expect(diagnostic).toContain('HERMES_PENDING_TURN_CAPACITY_REACHED');
    expect(diagnostic).not.toContain('installation_id_path');
  });
});
