import { describe, expect, it } from 'vitest';
import { judgmentStandardFixture } from '../test-support/judgment-standard-fixture';
import { BrowserSessionTransport, type ApiPath } from './transport';
import { JudgmentClient } from './judgment-client';

const settingsResponse = {
  p5Enabled: true,
  p5Revision: 1,
  judgmentStandardFormationEnabled: true,
  judgmentStandardFormationRevision: 1,
  decisionSupportEnabled: true,
  decisionSupportRevision: 1,
  proactiveReviewEnabled: false,
  proactiveReviewRevision: 0,
  automaticSearchEnabled: false,
  automaticSearchRevision: 0,
  disabledReviewKinds: [],
  disabledReviewKindsRevision: 0,
  restoreEpoch: 0,
};

class JudgmentTransport extends BrowserSessionTransport {
  readonly reads: ApiPath[] = [];
  readonly commands: Array<{ readonly path: ApiPath; readonly body: unknown }> = [];
  readonly keys: string[] = [];

  override read<T>(schema: { parse(input: unknown): T }, path: ApiPath): Promise<T> {
    this.reads.push(path);
    const body = path === '/api/v1/p5/settings' ? settingsResponse : path.includes('/external-evidence-checkpoints/') ? null : judgmentStandardFixture();
    return Promise.resolve(schema.parse(body));
  }

  override command(path: ApiPath, body?: unknown): Promise<unknown> {
    this.commands.push({ path, body });
    return Promise.resolve(path === '/api/v1/p5/settings' ? settingsResponse : { created: true, standard: judgmentStandardFixture() });
  }

  override enqueueCommand<T>(resourceKey: string, operation: () => Promise<T>): Promise<T> {
    this.keys.push(resourceKey);
    return operation();
  }
}

const settingsCommand = {
  p5Enabled: true,
  judgmentStandardFormationEnabled: true,
  decisionSupportEnabled: true,
  expectedP5Revision: 0,
  expectedJudgmentStandardFormationRevision: 0,
  expectedDecisionSupportRevision: 0,
} as const;

const standardCommand = {
  commandId: 'command-1',
  normativeText: 'Choose reversible changes when evidence is incomplete.',
  payload: judgmentStandardFixture().payload,
  temporalValidity: { kind: 'STANDING' as const },
  materialApplicabilityCovered: true,
  expectedP5Revision: 1,
  expectedJudgmentStandardFormationRevision: 1,
  expectedRestoreEpoch: 0,
};

describe('JudgmentClient', () => {
  it('uses only the typed P5 settings and judgment-standard routes', async () => {
    const transport = new JudgmentTransport();
    const client = new JudgmentClient(transport);

    await client.settings();
    await client.configure(settingsCommand);
    await client.create(standardCommand);
    await client.correct('cognition standard/1', {
      ...standardCommand,
      expectedRevisionId: 'revision-1',
      relation: 'SUPERSEDES',
    });
    await client.read('cognition standard/1');
    expect(await client.checkpointExternalEvidencePlan('cognition standard/1', 'checkpoint-1')).toBeNull();

    expect(transport.reads).toEqual([
      '/api/v1/p5/settings',
      '/api/v1/cognition/judgment-standards/cognition%20standard%2F1',
      '/api/v1/cognition/judgment-standards/cognition%20standard%2F1/external-evidence-checkpoints/checkpoint-1/plan',
    ]);
    expect(transport.commands).toEqual([
      { path: '/api/v1/p5/settings', body: settingsCommand },
      { path: '/api/v1/cognition/judgment-standards', body: standardCommand },
      {
        path: '/api/v1/cognition/judgment-standards/cognition%20standard%2F1/corrections',
        body: { ...standardCommand, expectedRevisionId: 'revision-1', relation: 'SUPERSEDES' },
      },
    ]);
    expect(transport.keys).toEqual(['p5-settings', 'judgment-standard:command-1', 'judgment-standard:cognition standard/1']);
  });
});
