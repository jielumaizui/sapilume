import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { lifecyclePayloadFixture } from '../test-support/installation-lifecycle-fixture.js';
import {
  discoverRepairOperationArtifact,
  publishRepairOperationArtifact,
  readRepairOperationArtifact,
  type RepairArtifactPlan,
} from './lifecycle-repair-artifact.js';

describe('lifecycle repair artifact', () => {
  it('freezes and reconstructs the exact service/effect/credential repair denominator', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-repair-artifact-'));
    const payload = lifecyclePayloadFixture(root, 'ACTIVE');
    const expectedPair = payload.launcherControl.installationState.activePair!;
    const plan: RepairArtifactPlan = {
      operationId: randomUUID(),
      repairScope: ['SERVICE', 'EXTERNAL_EFFECTS', 'CREDENTIAL_REFS'],
      expectedPair,
      beforeStateRef: { storeRevision: 2, stateSha256: 'a'.repeat(64) },
      expectedStateRef: { storeRevision: 2, stateSha256: 'a'.repeat(64) },
      serviceId: 'com.sapilume.core',
      serviceDefinition: Buffer.from('service'),
      serviceWasPresent: true,
      externalEffects: [{ kind: 'codex-plugin', objectRef: 'sapilume@sapilume-local', definitionDigest: `sha256:${'b'.repeat(64)}` }],
      credentialRefsToCreate: [{ service: 'com.sapilume.control-center', account: 'account' }],
      credentialRefsToRepair: [{ service: 'com.sapilume.connector', account: 'account' }],
    };
    const operationsRoot = join(root, 'operations');
    const descriptor = publishRepairOperationArtifact({ operationsRoot, platform: 'darwin', plan });
    expect(() => readRepairOperationArtifact({ descriptor, operationsRoot, plan })).not.toThrow();
    expect(discoverRepairOperationArtifact({ operationsRoot, platform: 'darwin', operationId: plan.operationId })).toEqual(descriptor);
    expect(() =>
      readRepairOperationArtifact({
        descriptor,
        operationsRoot,
        plan: { ...plan, serviceDefinition: Buffer.from('different') },
      }),
    ).toThrow(/action plan differs/u);
  });
});
