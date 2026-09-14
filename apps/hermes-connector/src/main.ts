#!/usr/bin/env node
import { CoreClientError } from '@sapilume/agent-connector-bridge/core-client';
import { AGENT_CONNECTOR_WIRE_MAX_BYTES } from '@sapilume/contracts/agent-connector-contract';
import { executeHermesBridgeRequest, reportHermesContextHandoff } from './bridge.js';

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
  let responseWritten = false;
  try {
    const raw = JSON.parse(await readStdin()) as unknown;
    const execution = await executeHermesBridgeRequest(raw);
    try {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(`${JSON.stringify(execution.response)}\n`, (error) => (error ? reject(error) : resolve()));
      });
      responseWritten = true;
    } catch (error) {
      if (execution.handoff !== null) await reportHermesContextHandoff(execution.handoff, 'FAILED');
      throw error;
    }
    if (execution.handoff !== null) await reportHermesContextHandoff(execution.handoff, 'REPORTED');
  } catch (error) {
    const errorCode = error instanceof CoreClientError ? error.code : 'HERMES_BRIDGE_OPERATION_FAILED';
    process.stderr.write(`${errorCode}\n`);
    if (!responseWritten) process.stdout.write('{"ok":false,"error_code":"HERMES_BRIDGE_REQUEST_INVALID"}\n');
    process.exitCode = 1;
  }
}

void main();
