import { vi } from 'vitest';
import { ContextClient } from '../api/context-client';
import { DataLifecycleClient } from '../api/data-lifecycle-client';
import { HiveClient } from '../api/hive-client';
import { SourcesClient } from '../api/sources-client';
import { SystemClient } from '../api/system-client';
import { BrowserSessionTransport } from '../api/transport';
import { ModelProfileClient } from '../api/model-profile-client';
import { UserControlClient } from '../api/user-control-client';
import { WorkshopClient } from '../api/workshop-client';

export class MemoryStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

export function stalledJsonResponse(status: number = 200): {
  readonly response: Response;
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly dispose: () => void;
} {
  const cancel = vi.fn();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (value) => {
      controller = value;
    },
    cancel,
  });
  return {
    response: new Response(body, { status, headers: { 'content-type': 'application/json' } }),
    cancel,
    dispose: () => controller.error(new Error('response fixture disposed')),
  };
}

export class RecordingTransport extends BrowserSessionTransport {
  readonly keys: string[] = [];

  override enqueueCommand<T>(resourceKey: string, _operation: () => Promise<T>): Promise<T> {
    this.keys.push(resourceKey);
    return Promise.resolve(undefined as T);
  }
}

export function makeClients() {
  const transport = new BrowserSessionTransport();
  return {
    context: new ContextClient(transport),
    dataLifecycle: new DataLifecycleClient(transport),
    hive: new HiveClient(transport),
    sources: new SourcesClient(transport),
    system: new SystemClient(transport),
    userControl: new UserControlClient(transport),
    modelProfiles: new ModelProfileClient(transport),
    workshop: new WorkshopClient(transport),
  };
}
