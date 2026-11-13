import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { startupSnapshot } from 'node:v8';
import { startQuickJsChild } from './quickjs-child-entry.js';
import { prepareQuickJsLibrary } from './quickjs-guest.js';

// The bundle banner supplies the build URL; restore rebases it before any request.
declare let __sapilumeModuleUrl: string;
const wasmBytes = readFileSync(createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm'));
void prepareQuickJsLibrary().then(() => {
  startupSnapshot.setDeserializeMainFunction(() => {
    __sapilumeModuleUrl = pathToFileURL(process.argv[1]!).href;
    startQuickJsChild(wasmBytes, () => {
      const addon: { exitSuccess: () => never } = createRequire(import.meta.url)('./capability_exit.node');
      return addon.exitSuccess();
    });
  });
});
