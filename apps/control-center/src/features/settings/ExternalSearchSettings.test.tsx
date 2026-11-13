// @vitest-environment happy-dom

import type { P5SettingsResponse } from '@sapilume/core/control-center/judgment-contract';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExternalSearchSettings } from './ExternalSearchSettings';
import { ApiCommandError } from '../../api/transport';

const mocks = vi.hoisted(() => ({
  externalSearchProfile: vi.fn(),
  externalSearchAuthorization: vi.fn(),
  externalSearchPreconditions: vi.fn(),
  saveExternalSearchProfile: vi.fn(),
  refreshExternalSearchAllowance: vi.fn(),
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
    expect(container.textContent).toContain('Saving this setup does not send a request');
    expect(container.textContent).toContain('external search and fetching ask Cloudflare');
    expect(container.textContent).toContain('Cloudflare receives that domain');
    expect(container.textContent).toContain('200/month untouchable');
    expect(container.textContent).toContain('2026-09-20 snapshot; recheck it before live use');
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

  it('preserves unsaved input and exposes unrecorded cleanup without claiming a committed profile', async () => {
    const ref = 'tavily-a875e79a-0bd9-48dd-8428-556d6ce27167-2cf754e3-2949-4b28-ae3e-2793bfd806af';
    mocks.saveExternalSearchProfile.mockRejectedValue(
      new ApiCommandError('EXTERNAL_SEARCH_PROFILE_SAVE_CLEANUP_FAILED', 500, {
        profileSaved: false,
        cleanup: [{ credentialRef: ref, cleanupRecord: 'NOT_RECORDED' }],
      }),
    );
    await act(async () => root.render(<ExternalSearchSettings locale="en" settings={settings} />));
    const key = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => setValue(key, 'tvly-synthetic-unsaved-secret'));
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save profile')!;
    await act(async () => save.click());
    expect(container.textContent).toContain('profile was not saved');
    expect(container.textContent).toContain('without saved cleanup records');
    expect(container.textContent).toContain(ref);
    expect(container.textContent).not.toContain('tvly-synthetic-unsaved-secret');
    expect(key.value).toBe('tvly-synthetic-unsaved-secret');
    expect(save.disabled).toBe(false);
    expect(mocks.externalSearchProfile).toHaveBeenCalledTimes(1);
    expect(mocks.approveExternalSearch).not.toHaveBeenCalled();
  });

  it('checks provider allowance only on explicit click and keeps an unknown reset visible', async () => {
    mocks.externalSearchProfile.mockResolvedValue(profile);
    mocks.externalSearchAuthorization.mockResolvedValue({ state: 'ACTIVE', generation: 1, profileGeneration: 1 });
    mocks.externalSearchPreconditions.mockResolvedValue({ ...preconditions, profileGeneration: 1, profileReady: true });
    mocks.refreshExternalSearchAllowance.mockResolvedValue({
      ...profile,
      generation: 2,
      confirmedCreditAllowance: {
        observedAtMs: 1,
        contractDigest: 'a'.repeat(64),
        pools: [{ quotaPoolRef: 'default', remainingCredits: 500, resetAtMs: null }],
      },
    });
    await act(async () => root.render(<ExternalSearchSettings locale="en" settings={settings} />));
    expect(mocks.refreshExternalSearchAllowance).not.toHaveBeenCalled();
    const check = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Check allowance with Tavily');
    if (check === undefined) throw new Error('missing allowance action');
    await act(async () => check.click());
    expect(mocks.refreshExternalSearchAllowance).toHaveBeenCalledWith(1);
    expect(container.textContent).toContain('Verified balance: default 500 credits. Exact reset time is unknown.');
    expect(container.textContent).toContain('This approval cannot cover new requests');
  });

  it('saves a bounded allowlist, retains an existing key, and revokes an excerpt approval', async () => {
    const updatedProfile = {
      ...profile,
      generation: 2,
      fetchEgressClass: 'HOST_ALLOWLIST' as const,
      resultHostAllowlist: ['example.org', 'docs.example.org'],
      credentialSlots: [profile.credentialSlots[0], { ordinal: 2, credentialRef: 'tavily-ref-2', quotaPoolRef: 'pool-2', status: 'READY' as const }],
    };
    mocks.externalSearchProfile.mockResolvedValue(profile);
    mocks.externalSearchPreconditions.mockResolvedValue({ ...preconditions, profileGeneration: 2, profileReady: true });
    mocks.saveExternalSearchProfile.mockResolvedValue(updatedProfile);
    mocks.approveExternalSearch.mockResolvedValue({ state: 'ACTIVE', generation: 1, profileGeneration: 2 });
    mocks.revokeExternalSearch.mockResolvedValue({ state: 'REVOKED', generation: 2, profileGeneration: 2 });
    await act(async () => root.render(<ExternalSearchSettings locale="en" settings={settings} />));

    const fetchPolicy = container.querySelector<HTMLSelectElement>('select');
    if (fetchPolicy === null) throw new Error('missing fetch policy');
    await act(async () => {
      fetchPolicy.value = 'HOST_ALLOWLIST';
      fetchPolicy.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const hostnames = [...container.querySelectorAll<HTMLInputElement>('input')].find((input) => input.parentElement?.textContent?.includes('Hostnames'));
    if (hostnames === undefined) throw new Error('missing hostnames');
    await act(async () => setValue(hostnames, ' example.org, ,docs.example.org '));
    const add = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Add key');
    if (add === undefined) throw new Error('missing add key');
    await act(async () => add.click());
    const keys = container.querySelectorAll<HTMLInputElement>('input[type="password"]');
    expect(keys).toHaveLength(2);
    await act(async () => setValue(keys[1]!, 'tvly-synthetic-isolated-credential-0002'));
    const pool = [...container.querySelectorAll<HTMLSelectElement>('select')].find((select) => select.querySelector('option[value="pool-2"]') !== null);
    if (pool === undefined) throw new Error('missing independent quota-pool declaration');
    await act(async () => {
      pool.value = 'pool-2';
      pool.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save profile');
    if (save === undefined) throw new Error('missing save action');
    await act(async () => save.click());
    expect(mocks.saveExternalSearchProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        fetchEgressClass: 'HOST_ALLOWLIST',
        resultHostAllowlist: ['example.org', 'docs.example.org'],
        credentialSlots: [
          { ordinal: 1, quotaPoolRef: 'default', credential: { action: 'keep' } },
          { ordinal: 2, quotaPoolRef: 'pool-2', credential: { action: 'set', secret: 'tvly-synthetic-isolated-credential-0002' } },
        ],
      }),
    );
    expect(container.textContent).not.toContain('tvly-synthetic-isolated-credential-0002');

    const scope = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((input) =>
      input.parentElement?.textContent?.includes('Standard requirement'),
    );
    if (scope === undefined) throw new Error('missing scope');
    await act(async () => scope.click());
    const retention = [...container.querySelectorAll<HTMLSelectElement>('select')].find((select) => select.querySelector('option[value="EXCERPT"]') !== null);
    if (retention === undefined) throw new Error('missing retention');
    await act(async () => {
      retention.value = 'EXCERPT';
      retention.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const approval = container.querySelector<HTMLTextAreaElement>('textarea');
    if (approval === null) throw new Error('missing approval');
    await act(async () => setValue(approval, 'I approve public queries and readable excerpts.'));
    const approve = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save separate authorization');
    if (approve === undefined) throw new Error('missing approval action');
    await act(async () => approve.click());
    expect(mocks.approveExternalSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: expect.objectContaining({
          allowedGapTargetKinds: ['USER_REQUEST', 'STANDARD_REQUIREMENT'],
          hostAllowlist: ['example.org', 'docs.example.org'],
          retentionPolicy: { kind: 'EXCERPT', maxDurationDays: 30 },
        }),
      }),
    );
    const revoke = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Revoke external search authorization');
    if (revoke === undefined) throw new Error('missing revoke action');
    await act(async () => revoke.click());
    expect(mocks.revokeExternalSearch).toHaveBeenCalledWith(1);
    expect(container.textContent).toContain('Approved evidence-gap scope');
  });

  it('moves a later slot with its sole quota-pool representative without moving another shared pool', async () => {
    const threeSlots = {
      ...profile,
      credentialSlots: [
        profile.credentialSlots[0],
        { ordinal: 2, credentialRef: 'tavily-ref-2', quotaPoolRef: 'pool-2', status: 'READY' as const },
        { ordinal: 3, credentialRef: 'tavily-ref-3', quotaPoolRef: 'pool-2', status: 'READY' as const },
      ],
    };
    mocks.externalSearchProfile.mockResolvedValue(threeSlots);
    mocks.saveExternalSearchProfile.mockResolvedValue({
      ...threeSlots,
      generation: 2,
      credentialSlots: [threeSlots.credentialSlots[0], threeSlots.credentialSlots[1], { ...threeSlots.credentialSlots[2], quotaPoolRef: 'default' }],
    });
    await act(async () => root.render(<ExternalSearchSettings locale="en" settings={settings} />));
    const poolSelects = [...container.querySelectorAll<HTMLSelectElement>('select')].filter(
      (select) => select.querySelector('option[value="pool-2"]') !== null,
    );
    expect(poolSelects).toHaveLength(2);
    await act(async () => {
      poolSelects[0]!.value = 'default';
      poolSelects[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(poolSelects[1]!.value).toBe('default');
    await act(async () => {
      poolSelects[0]!.value = 'pool-2';
      poolSelects[0]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(poolSelects[1]!.value).toBe('default');
    const save = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Save profile');
    if (save === undefined) throw new Error('missing save action');
    await act(async () => save.click());
    expect(mocks.saveExternalSearchProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        credentialSlots: [
          { ordinal: 1, quotaPoolRef: 'default', credential: { action: 'keep' } },
          { ordinal: 2, quotaPoolRef: 'pool-2', credential: { action: 'keep' } },
          { ordinal: 3, quotaPoolRef: 'default', credential: { action: 'keep' } },
        ],
      }),
    );
  });
});
