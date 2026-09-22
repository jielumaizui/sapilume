// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { P5SettingsResponse } from '@sapilume/core/control-center/judgment-contract';
import { ExternalSearchSettings } from './ExternalSearchSettings';

const mocks = vi.hoisted(() => ({
  externalSearchProfile: vi.fn(),
  externalSearchAuthorization: vi.fn(),
  externalSearchPreconditions: vi.fn(),
  saveExternalSearchProfile: vi.fn(),
  approveExternalSearch: vi.fn(),
  revokeExternalSearch: vi.fn(),
}));
vi.mock('../../api/judgment-client', () => ({ judgmentClient: mocks }));

const settings: P5SettingsResponse = {
  p5Enabled: true,
  p5Revision: 1,
  judgmentStandardFormationEnabled: false,
  judgmentStandardFormationRevision: 0,
  decisionSupportEnabled: false,
  decisionSupportRevision: 0,
  proactiveReviewEnabled: false,
  proactiveReviewRevision: 0,
  automaticSearchEnabled: true,
  automaticSearchRevision: 1,
  disabledReviewKinds: [],
  disabledReviewKindsRevision: 0,
  restoreEpoch: 0,
};
const preconditions = {
  authorizationGeneration: 0,
  p5Revision: 1,
  automaticSearchRevision: 1,
  profileGeneration: null,
  profileReady: false,
  dataPermissionGeneration: 0,
  deletionGeneration: 0,
  restoreEpoch: 0,
};
const profile = {
  profileId: 'a875e79a-0bd9-48dd-8428-556d6ce27167',
  generation: 1,
  restoreEpoch: 0,
  enabled: true,
  providerAdapterId: 'TAVILY_SEARCH_V1',
  destinationFingerprint: `sha256:${'a'.repeat(64)}`,
  searchDepth: 'BASIC',
  topic: 'GENERAL',
  fetchEgressClass: 'PUBLIC_HTTPS_SSRF_GUARDED',
  resultHostAllowlist: [],
  redirectPolicy: 'SAME_ORIGIN_ONLY',
  credentialSlots: [{ ordinal: 1, credentialRef: 'tavily-ref-1', quotaPoolRef: 'default', status: 'READY' }],
  confirmedCreditAllowance: null,
  automaticSearchDailyLimit: 20,
  automaticSearchMonthlyCreditLimit: 600,
  totalSearchDailyLimit: 25,
  totalSearchMonthlyCreditLimit: 800,
  monthlyReserveCreditFloor: 200,
  maxProviderSendIntents: 2,
  maxSemanticRounds: 2,
  maxResultsPerRound: 5,
  maxFetches: 5,
  fetchRequestDailyLimit: 25,
  byteDailyLimit: 50 * 1024 * 1024,
  knownCostDailyLimitUsd: 0,
  allowUnknownCost: false,
  updatedAtMs: 1,
} as const;

function setValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(element.constructor.prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ExternalSearchSettings', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    mocks.externalSearchProfile.mockResolvedValue(null);
    mocks.externalSearchAuthorization.mockResolvedValue(null);
    mocks.externalSearchPreconditions.mockResolvedValue(preconditions);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps the whole setup local, omits secrets from the read view and requires a separate exact approval', async () => {
    mocks.saveExternalSearchProfile.mockResolvedValue(profile);
    mocks.externalSearchPreconditions
      .mockResolvedValueOnce(preconditions)
      .mockResolvedValueOnce({ ...preconditions, profileGeneration: 1, profileReady: true });
    mocks.approveExternalSearch.mockResolvedValue({ state: 'ACTIVE', generation: 1 });
    await act(async () => root.render(<ExternalSearchSettings locale="en" settings={settings} />));
    expect(container.textContent).toContain('Search and fetch are unreachable');
    expect(container.textContent).toContain('200/month untouchable');
    expect(container.textContent).toContain('2026-09-20 historical snapshot; recheck before real sending');
    expect(container.textContent).not.toContain('2026-09-22');
    const key = container.querySelector<HTMLInputElement>('input[type="password"]');
    if (key === null) throw new Error('missing key field');
    await act(async () => setValue(key, 'tvly-synthetic-isolated-credential-0001'));
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save profile');
    if (save === undefined) throw new Error('missing save action');
    await act(async () => save.click());
    expect(mocks.saveExternalSearchProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialSlots: [{ ordinal: 1, quotaPoolRef: 'default', credential: { action: 'set', secret: 'tvly-synthetic-isolated-credential-0001' } }],
      }),
    );
    expect(container.textContent).not.toContain('tvly-synthetic-isolated-credential-0001');
    expect(container.textContent).toContain('Slot 1: ready · quota pool default');
    const approval = container.querySelector<HTMLTextAreaElement>('textarea');
    if (approval === null) throw new Error('missing approval field');
    await act(async () => setValue(approval, 'I approve public Tavily queries for my explicit evidence requests.'));
    const approve = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save separate authorization');
    if (approve === undefined) throw new Error('missing approval action');
    expect(approve.disabled).toBe(false);
    await act(async () => approve.click());
    expect(mocks.approveExternalSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedProfileGeneration: 1,
        approvalText: 'I approve public Tavily queries for my explicit evidence requests.',
        scope: expect.objectContaining({ allowedGapTargetKinds: ['USER_REQUEST'], allowRawUserTerms: false, retentionPolicy: { kind: 'METADATA_ONLY' } }),
      }),
    );
  });
});
