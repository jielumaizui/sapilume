import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runE2EWithCleanup } from './process-message';

interface ClosableBrowserContext {
  close(): Promise<void>;
}

interface OwnedBrowserProfileOperations<Context extends ClosableBrowserContext> {
  readonly createProfile?: () => string;
  readonly launch: (profile: string) => Promise<Context>;
  readonly removeProfile?: (profile: string) => void | Promise<void>;
}

export async function withOwnedBrowserProfile<Context extends ClosableBrowserContext, Result>(
  label: string,
  operations: OwnedBrowserProfileOperations<Context>,
  body: (context: Context) => Result | Promise<Result>,
): Promise<Result> {
  const profile = operations.createProfile?.() ?? mkdtempSync(join(tmpdir(), 'sapilume-browser-zoom-'));
  let context: Context | null = null;
  let result!: Result;
  await runE2EWithCleanup(label, async () => {
    context = await operations.launch(profile);
    result = await body(context);
  }, [() => context?.close(), () => operations.removeProfile?.(profile) ?? rmSync(profile, { recursive: true, force: true })]);
  return result;
}
