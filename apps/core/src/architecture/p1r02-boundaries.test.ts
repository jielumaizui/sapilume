import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../../../..');
const read = (path: string) => readFileSync(resolve(repoRoot, path), 'utf8');
const exists = (path: string) => existsSync(resolve(repoRoot, path));

function productionFiles(directory: string): string[] {
  return readdirSync(resolve(repoRoot, directory), { withFileTypes: true }).flatMap((entry) => {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) return productionFiles(path);
    return entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts')
      ? [path]
      : [];
  });
}

describe('P1R-02 architecture boundaries', () => {
  it('deletes every replaced central HTTP and Web production path', () => {
    const replacedPaths = [
      'apps/core/src/adapters/loopback-http/browser-control-routes.ts',
      'apps/core/src/adapters/loopback-http/operations-routes.ts',
      'apps/core/src/adapters/loopback-http/source-cognition-routes.ts',
      'apps/core/src/adapters/loopback-http/control-center-contract.ts',
      'apps/control-center/src/api/control-center-client.ts',
    ];
    for (const path of replacedPaths) {
      expect(exists(path), path).toBe(false);
    }

    const activeProduction = [
      ...productionFiles('apps/core/src'),
      ...productionFiles('apps/control-center/src'),
    ];
    for (const replacedPath of replacedPaths) {
      const replacedName = replacedPath.split('/').at(-1)?.replace(/\.ts$/, '') ?? '';
      for (const path of activeProduction) {
        expect(read(path), `${path} still references ${replacedName}`).not.toContain(replacedName);
      }
    }
  });

  it('registers all seven vertical routes directly from the server composition', () => {
    const server = read('apps/core/src/adapters/loopback-http/server.ts');
    for (const vertical of [
      'System',
      'UserControl',
      'DataLifecycle',
      'Sources',
      'Workshop',
      'Hive',
      'Context',
    ]) {
      expect(server, vertical).toContain(`register${vertical}Routes(controlCenterRoutes)`);
    }
  });

  it('keeps AgentRuntime storage inside its owner and the Gateway facade bounded', () => {
    const runtimeRepository = read(
      'apps/core/src/adapters/sqlite/agent-runtime-repository.ts',
    );
    const gateway = read(
      'apps/core/src/gateway/local-agent-gateway/local-agent-gateway.ts',
    );
    expect(runtimeRepository).not.toMatch(/(?:lag|se)_connector_(?:turns|inbox)/);
    expect(runtimeRepository).not.toContain('connector_turn_id');
    expect(gateway.split('\n').length).toBeLessThanOrEqual(600);
  });
});
