import { openSync } from 'node:fs';
import { createServer } from 'node:net';

const port = Number(process.argv[2]);
const heldFilePath = process.argv[3];
if (!Number.isInteger(port) || port < 1 || heldFilePath === undefined) throw new Error('process lifecycle child arguments are invalid');

const heldFile = openSync(heldFilePath, 'w');
const server = createServer(() => undefined);
server.listen(port, '127.0.0.1', () => {
  process.send?.({ type: 'fixture-ready', pid: process.pid, port, heldFile });
});

process.on('message', () => undefined);
process.on('disconnect', () => undefined);
process.on('SIGINT', () => undefined);
process.on('SIGTERM', () => undefined);
