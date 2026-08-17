#!/usr/bin/env node
import { handleHermesBridgeRequest } from './bridge.js';
import { AGENT_CONNECTOR_WIRE_MAX_BYTES } from '@sapilume/contracts/agent-connector-contract';

const MAX_STDIN_BYTES = AGENT_CONNECTOR_WIRE_MAX_BYTES;

function readStdin(): Promise<string> {
  return new Promise((resolveRead, rejectRead) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    process.stdin.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_STDIN_BYTES) {
        process.stdin.destroy();
        rejectRead(new Error('HERMES_BRIDGE_REQUEST_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.once('end', () => resolveRead(Buffer.concat(chunks).toString('utf8')));
    process.stdin.once('error', rejectRead);
  });
}

async function main(): Promise<void> {
  try {
    const raw = JSON.parse(await readStdin()) as unknown;
    process.stdout.write(`${JSON.stringify(await handleHermesBridgeRequest(raw))}\n`);
  } catch {
    process.stdout.write('{"ok":false,"error_code":"HERMES_BRIDGE_REQUEST_INVALID"}\n');
    process.exitCode = 1;
  }
}

void main();
