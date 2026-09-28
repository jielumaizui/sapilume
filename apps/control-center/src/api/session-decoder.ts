import {
  ControlCenterSessionSchema,
  ControlCenterSessionBootstrapSchema,
  ControlCenterSessionEnvelopeSchema,
  ControlCenterSessionBootstrapEnvelopeSchema,
  type ControlCenterSession,
  type ControlCenterSessionBootstrap,
} from '@sapilume/core/control-center/system-contract';
import { DataUseGrantViewSchema } from '@sapilume/core/control-center/data-lifecycle-contract';

const yieldToBrowser = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function decodeSession(body: unknown, bootstrap: false): Promise<ControlCenterSession>;
export function decodeSession(body: unknown, bootstrap: true): Promise<ControlCenterSessionBootstrap>;
export async function decodeSession(body: unknown, bootstrap: boolean): Promise<ControlCenterSession | ControlCenterSessionBootstrap> {
  const envelope = bootstrap ? ControlCenterSessionBootstrapEnvelopeSchema.parse(body) : ControlCenterSessionEnvelopeSchema.parse(body);
  if (envelope.dataUses.reduce((total, overview) => total + overview.grants.length, 0) <= 256) {
    return bootstrap ? ControlCenterSessionBootstrapSchema.parse(body) : ControlCenterSessionSchema.parse(body);
  }
  // Exact per-operation grants remain fully visible and validated. Yield
  // between bounded validation quanta instead of blocking paint on thousands
  // of grants in the same microtask as the response's JSON decoding.
  await yieldToBrowser();
  let deadline = performance.now() + 8;
  const dataUses: ControlCenterSession['dataUses'] = [];
  for (const overview of envelope.dataUses) {
    const grants: ControlCenterSession['dataUses'][number]['grants'] = [];
    for (const input of overview.grants) {
      grants.push(DataUseGrantViewSchema.parse(input));
      if (performance.now() >= deadline) {
        await yieldToBrowser();
        deadline = performance.now() + 8;
      }
    }
    dataUses.push({ ...overview, grants });
  }
  return { ...envelope, dataUses };
}
