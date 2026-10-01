import { createRequire } from 'node:module';
import { copyFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const coreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'core');
const requireFromCore = createRequire(join(coreRoot, 'package.json'));
copyFileSync(requireFromCore.resolve('@jitl/quickjs-wasmfile-release-sync/wasm'), join(coreRoot, 'dist', 'adapters', 'capability-runtime', 'quickjs.wasm'));
