import type {
  ExternalSearchAuthorizationPreconditionsResponse,
  ExternalSearchAuthorizationResponse,
  ExternalSearchProfileResponse,
  P5SettingsResponse,
} from '@sapilume/core/control-center/judgment-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { judgmentClient } from '../../api/judgment-client';
import styles from './external-search-settings.module.css';
import { PublicSearchInputPicker } from './PublicSearchInputPicker';

type Slot = { readonly credentialRef: string | null; readonly secret: string; readonly quotaPoolRef: string };
type GapKind = 'USER_REQUEST' | 'STANDARD_REQUIREMENT' | 'REVIEW_FINDING_ITEM';
const gapKindLabels: Record<GapKind, { readonly zh: string; readonly en: string }> = {
  USER_REQUEST: { zh: '用户主动请求', en: 'User request' },
  STANDARD_REQUIREMENT: { zh: '标准证据要求', en: 'Standard requirement' },
  REVIEW_FINDING_ITEM: { zh: '复盘结论缺口', en: 'Review finding item' },
};

export function ExternalSearchSettings({ locale, settings }: { readonly locale: Locale; readonly settings: P5SettingsResponse | null }) {
  const [profile, setProfile] = useState<ExternalSearchProfileResponse>(null);
  const [authorization, setAuthorization] = useState<ExternalSearchAuthorizationResponse>(null);
  const [preconditions, setPreconditions] = useState<ExternalSearchAuthorizationPreconditionsResponse | null>(null);
  const [slots, setSlots] = useState<Slot[]>([{ credentialRef: null, secret: '', quotaPoolRef: 'default' }]);
  const [enabled, setEnabled] = useState(false);
  const [hostPolicy, setHostPolicy] = useState<'PUBLIC_HTTPS_SSRF_GUARDED' | 'HOST_ALLOWLIST'>('PUBLIC_HTTPS_SSRF_GUARDED');
  const [hosts, setHosts] = useState('');
  const [gapKinds, setGapKinds] = useState<readonly GapKind[]>(['USER_REQUEST']);
  const [retention, setRetention] = useState<'METADATA_ONLY' | 'EXCERPT'>('METADATA_ONLY');
  const [approvalText, setApprovalText] = useState('');
  const [allowPublicWeb, setAllowPublicWeb] = useState(false);
  const [showPublicPassages, setShowPublicPassages] = useState(false);
  const [publicSpans, setPublicSpans] = useState<
    NonNullable<NonNullable<ExternalSearchAuthorizationResponse>['scope']['publicInputPolicy']>['declaredPublicSpans']
  >([]);
  const [error, setError] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const commandId = useRef(crypto.randomUUID());

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      judgmentClient.externalSearchProfile(controller.signal),
      judgmentClient.externalSearchAuthorization(controller.signal),
      judgmentClient.externalSearchPreconditions(controller.signal),
    ]).then(
      ([nextProfile, nextAuthorization, nextPreconditions]) => {
        if (controller.signal.aborted) return;
        setProfile(nextProfile);
        setAuthorization(nextAuthorization);
        setPreconditions(nextPreconditions);
        if (nextProfile !== null) {
          setEnabled(nextProfile.enabled);
          setHostPolicy(nextProfile.fetchEgressClass);
          setHosts(nextProfile.resultHostAllowlist.join(', '));
          setSlots(
            nextProfile.credentialSlots.map((slot) => ({
              credentialRef: slot.status === 'READY' ? slot.credentialRef : null,
              secret: '',
              quotaPoolRef: slot.quotaPoolRef,
            })),
          );
        }
      },
      (failure) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, []);

  const updateSlot = (index: number, secret: string) => setSlots((current) => current.map((slot, ordinal) => (ordinal === index ? { ...slot, secret } : slot)));
  const updatePool = (index: number, quotaPoolRef: string) =>
    setSlots((current) => {
      const previous = current[index]!.quotaPoolRef;
      const previousStillUsed = current.slice(0, index).some((slot) => slot.quotaPoolRef === previous);
      return current.map((slot, ordinal) =>
        ordinal === index || (ordinal > index && !previousStillUsed && slot.quotaPoolRef === previous) ? { ...slot, quotaPoolRef } : slot,
      );
    });
  const allowlist = () =>
    hostPolicy === 'HOST_ALLOWLIST'
      ? hosts
          .split(',')
          .map((host) => host.trim())
          .filter(Boolean)
      : [];
  const saveProfile = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await judgmentClient.saveExternalSearchProfile({
        expectedGeneration: profile?.generation ?? 0,
        enabled,
        fetchEgressClass: hostPolicy,
        resultHostAllowlist: allowlist(),
        credentialSlots: slots.map((slot, index) => ({
          ordinal: index + 1,
          quotaPoolRef: slot.quotaPoolRef,
          credential: slot.secret === '' && slot.credentialRef !== null ? { action: 'keep' as const } : { action: 'set' as const, secret: slot.secret },
        })),
      });
      setProfile(next);
      if (next !== null)
        setSlots(
          next.credentialSlots.map((slot) => ({
            credentialRef: slot.status === 'READY' ? slot.credentialRef : null,
            secret: '',
            quotaPoolRef: slot.quotaPoolRef,
          })),
        );
      setPreconditions(await judgmentClient.externalSearchPreconditions());
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const refreshAllowance = async () => {
    if (busy || profile === null) return;
    setBusy(true);
    setError(null);
    try {
      setProfile(await judgmentClient.refreshExternalSearchAllowance(profile.generation));
      setPreconditions(await judgmentClient.externalSearchPreconditions());
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const approve = async () => {
    if (busy || profile === null || preconditions?.profileGeneration === null || preconditions?.profileGeneration === undefined) return;
    setBusy(true);
    setError(null);
    try {
      const result = await judgmentClient.approveExternalSearch({
        commandId: commandId.current,
        approvalText,
        scope: {
          allowedGapTargetKinds: [...gapKinds],
          queryPayloadClass: 'PUBLIC_ABSTRACTED_GAP_V1',
          allowRawUserTerms: false,
          ...(allowPublicWeb || publicSpans.length > 0 ? { publicInputPolicy: { allowAdmittedWeb: allowPublicWeb, declaredPublicSpans: publicSpans } } : {}),
          providerApiDestinationFingerprint: profile.destinationFingerprint,
          resultFetchEgressClass: hostPolicy,
          hostAllowlist: allowlist(),
          allowedMediaTypes: ['text/html', 'text/plain', 'application/pdf'],
          maxRepresentationBytes: 2 * 1024 * 1024,
          retentionPolicy: retention === 'EXCERPT' ? { kind: 'EXCERPT', maxDurationDays: 30 } : { kind: 'METADATA_ONLY' },
          validUntilMs: null,
        },
        expectedAuthorizationGeneration: preconditions.authorizationGeneration,
        expectedP5Revision: preconditions.p5Revision,
        expectedAutomaticSearchRevision: preconditions.automaticSearchRevision,
        expectedProfileGeneration: preconditions.profileGeneration,
        expectedDataPermissionGeneration: preconditions.dataPermissionGeneration,
        expectedDeletionGeneration: preconditions.deletionGeneration,
        expectedRestoreEpoch: preconditions.restoreEpoch,
      });
      setAuthorization(result);
      setPreconditions(await judgmentClient.externalSearchPreconditions());
      commandId.current = crypto.randomUUID();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (busy || authorization === null) return;
    setBusy(true);
    setError(null);
    try {
      setAuthorization(await judgmentClient.revokeExternalSearch(authorization.generation));
      setPreconditions(await judgmentClient.externalSearchPreconditions());
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const toggleGap = (kind: GapKind) => {
    commandId.current = crypto.randomUUID();
    setGapKinds((current) => (current.includes(kind) ? current.filter((item) => item !== kind) : [...current, kind]));
  };
  const verifiedBalance =
    profile?.confirmedCreditAllowance?.pools.map((pool) => `${pool.quotaPoolRef} ${pool.remainingCredits} credits`).join(locale === 'zh' ? '；' : '; ') ?? '';

  return (
    <section className={styles.card} aria-labelledby="external-search-setup-heading">
      <h2 id="external-search-setup-heading">{locale === 'zh' ? 'Tavily 外部证据配置与授权' : 'Tavily external evidence setup'}</h2>
      <p>
        {locale === 'zh'
          ? '保存配置和授权本身不会发送请求。只有合资格缺口、逐次确认的公开问题和已核实额度同时满足，才能启动搜索与抓取。'
          : 'Saving this setup does not send a request. Search and fetch require an eligible gap, approved public question, and verified allowance.'}
      </p>
      <p>
        {locale === 'zh'
          ? '公开查询会发送给 Tavily；多个 API key 通常共享同一账户额度。不得发送姓名、内部路径、会话内容或原始复盘。'
          : 'Public queries go to Tavily. Multiple API keys usually share one account quota. Never send names, internal paths, session content or raw reviews.'}
      </p>
      <p>
        {locale === 'zh'
          ? '使用代理或 VPN 时，如果系统 DNS 仅返回 fake-IP，外部搜索和抓取会经已选代理向 Cloudflare 查询目的域名的 DNS 地址；该域名会提供给 Cloudflare。没有代理时使用本机 DNS。'
          : 'With a proxy or VPN, if system DNS returns only fake IPs, external search and fetching ask Cloudflare ' +
            'for the destination domain’s DNS addresses through the selected proxy. Cloudflare receives that domain. ' +
            'Without a proxy, system DNS is used.'}
      </p>
      <p className={styles.links}>
        <a href="https://app.tavily.com/" target="_blank" rel="noopener noreferrer">
          {locale === 'zh' ? '注册 / 登录' : 'Sign up / sign in'}
        </a>
        <a href="https://help.tavily.com/articles/9170796666-how-can-i-create-an-api-key" target="_blank" rel="noopener noreferrer">
          API key
        </a>
        <a href="https://www.tavily.com/terms" target="_blank" rel="noopener noreferrer">
          Terms
        </a>
        <a href="https://www.tavily.com/acceptable-use-policy" target="_blank" rel="noopener noreferrer">
          AUP
        </a>
        <a href="https://www.tavily.com/privacy" target="_blank" rel="noopener noreferrer">
          Privacy
        </a>
      </p>
      <div className={styles.fields}>
        <label>
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          {locale === 'zh' ? '配置启用（不是外发授权）' : 'Enable profile (not disclosure authorization)'}
        </label>
        <label>
          {locale === 'zh' ? '结果抓取范围' : 'Result fetch policy'}
          <select
            value={hostPolicy}
            onChange={(event) => {
              setHostPolicy(event.target.value as typeof hostPolicy);
              commandId.current = crypto.randomUUID();
            }}
          >
            <option value="PUBLIC_HTTPS_SSRF_GUARDED">{locale === 'zh' ? '受保护的公开 HTTPS' : 'Guarded public HTTPS'}</option>
            <option value="HOST_ALLOWLIST">{locale === 'zh' ? '仅指定主机' : 'Host allowlist only'}</option>
          </select>
        </label>
        {hostPolicy === 'HOST_ALLOWLIST' ? (
          <label>
            {locale === 'zh' ? '主机名（逗号分隔）' : 'Hostnames (comma-separated)'}
            <input
              value={hosts}
              onChange={(event) => {
                setHosts(event.target.value);
                commandId.current = crypto.randomUUID();
              }}
            />
          </label>
        ) : null}
        {slots.map((slot, index) => (
          <div key={index}>
            <label>
              API key {index + 1}
              <input
                type="password"
                autoComplete="off"
                value={slot.secret}
                placeholder={slot.credentialRef === null ? '' : locale === 'zh' ? '留空则保留现有 key' : 'Leave empty to keep existing key'}
                onChange={(event) => updateSlot(index, event.target.value)}
              />
            </label>
            {index > 0 ? (
              <label>
                {locale === 'zh' ? '额度池关系' : 'Quota pool relationship'}
                <select value={slot.quotaPoolRef} onChange={(event) => updatePool(index, event.target.value)}>
                  {[...new Set(slots.slice(0, index).map((item) => item.quotaPoolRef)), `pool-${index + 1}`].map((poolRef) => (
                    <option key={poolRef} value={poolRef}>
                      {poolRef === `pool-${index + 1}`
                        ? locale === 'zh'
                          ? '独立额度池（仅限已确认的合法账户或项目）'
                          : 'Separate quota pool (provider-confirmed independent allowance only)'
                        : locale === 'zh'
                          ? `与 ${poolRef} 共用额度`
                          : `Share quota with ${poolRef}`}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        ))}
        <div className={styles.actions}>
          <button
            type="button"
            disabled={busy || slots.length >= 3}
            onClick={() => setSlots((current) => [...current, { credentialRef: null, secret: '', quotaPoolRef: 'default' }])}
          >
            {locale === 'zh' ? '添加 key' : 'Add key'}
          </button>
          <button type="button" disabled={busy || slots.length <= 1} onClick={() => setSlots((current) => current.slice(0, -1))}>
            {locale === 'zh' ? '移除末位 key' : 'Remove last key'}
          </button>
          <button
            type="button"
            disabled={busy || slots.some((slot) => slot.credentialRef === null && slot.secret.length < 16)}
            onClick={() => void saveProfile()}
          >
            {locale === 'zh' ? '保存配置' : 'Save profile'}
          </button>
        </div>
      </div>
      {profile !== null ? (
        <div>
          <ul aria-label={locale === 'zh' ? '已保存的凭据槽' : 'Saved credential slots'}>
            {profile.credentialSlots.map((slot) => (
              <li key={slot.ordinal}>
                {locale === 'zh'
                  ? `槽位 ${slot.ordinal}：${slot.status === 'READY' ? '就绪' : '需重新绑定'} · 额度池 ${slot.quotaPoolRef}`
                  : `Slot ${slot.ordinal}: ${slot.status === 'READY' ? 'ready' : 'needs rebind'} · quota pool ${slot.quotaPoolRef}`}
              </li>
            ))}
          </ul>
          <button type="button" disabled={busy || profile.credentialSlots.some((slot) => slot.status !== 'READY')} onClick={() => void refreshAllowance()}>
            {locale === 'zh' ? '向 Tavily 查询额度' : 'Check allowance with Tavily'}
          </button>
          {profile.confirmedCreditAllowance === null ? null : (
            <p role="status">
              {locale === 'zh' ? `已核验余额：${verifiedBalance}。精确重置时间未知。` : `Verified balance: ${verifiedBalance}. Exact reset time is unknown.`}
            </p>
          )}
        </div>
      ) : null}
      <p>
        {locale === 'zh'
          ? '全局上限：自动 20 次/日、600 credits/月；总量 25 次/日、800 credits/月；每月至少 200 credits 不可消费。单次最多 2 次 Basic 请求、5 次抓取；当前没有可扣减的预算预留。'
          : 'Caps: auto 20/day, 600 credits/month; total 25/day, 800/month; 200/month untouchable. Per search: 2 Basic requests, 5 fetches. No reservation.'}
      </p>
      <p>
        {locale === 'zh'
          ? '抓取上限：25 次/日、50 MiB/日；已知费用默认上限 $0/日，未知费用不允许；重定向仅同源。'
          : 'Fetch caps: 25/day and 50 MiB/day. Known-cost cap defaults to $0/day, unknown cost is disallowed, and redirects stay on the same origin.'}
      </p>
      <p>
        {locale === 'zh'
          ? '保存配置不会查询额度；上方按钮会向 Tavily 发送 API key 作只读查询。查询会更新配置版本，已有外发授权需重新批准。费用与精确重置时间仍未知。'
          : [
              'Saving does not check allowance. The button sends the API key to Tavily for a read-only check.',
              'Refreshing changes the profile generation, so existing disclosure approval must be renewed.',
              'Cost and exact reset time remain unknown.',
            ].join(' ')}
      </p>
      <p>
        {locale === 'zh'
          ? 'Tavily API 与费用合同仅有 2026-09-20 历史快照；真实发送前必须重核。保存本页不会联系 Tavily。'
          : 'The Tavily API and pricing contract has a 2026-09-20 snapshot; recheck it before live use. Saving this page does not contact Tavily.'}
      </p>
      {authorization?.state === 'ACTIVE' ? (
        <div>
          <p>
            {locale === 'zh'
              ? '本地授权已记录。逐条确认的查询由你启动；在持续工作设置中另选公开求证后，合资格公开查询可自动执行。'
              : 'Authorization saved. Start exact queries explicitly. ' +
                'Eligible public queries run automatically after you select public search in continuous work.'}
          </p>
          {profile?.generation !== authorization.profileGeneration || !preconditions?.profileReady ? (
            <p role="status">
              {locale === 'zh'
                ? '当前配置或凭据已变化；旧授权不能用于新请求。请撤销后重新批准。'
                : 'The profile or credential changed. This approval cannot cover new requests; revoke and approve again.'}
            </p>
          ) : null}
          <button type="button" disabled={busy} onClick={() => void revoke()}>
            {locale === 'zh' ? '撤销外部搜索授权' : 'Revoke external search authorization'}
          </button>
        </div>
      ) : (
        <div className={styles.fields}>
          <h3>{locale === 'zh' ? '批准的证据缺口范围' : 'Approved evidence-gap scope'}</h3>
          {(['USER_REQUEST', 'STANDARD_REQUIREMENT', 'REVIEW_FINDING_ITEM'] as const).map((kind) => (
            <label key={kind}>
              <input type="checkbox" checked={gapKinds.includes(kind)} onChange={() => toggleGap(kind)} />
              {gapKindLabels[kind][locale]}
            </label>
          ))}
          <label>
            <input
              type="checkbox"
              checked={allowPublicWeb}
              onChange={(event) => {
                setAllowPublicWeb(event.target.checked);
                commandId.current = crypto.randomUUID();
              }}
            />
            {locale === 'zh' ? '允许自动查询使用已准入公开网页中的术语' : 'Allow admitted public web content to supply automatic query terms'}
          </label>
          <button type="button" onClick={() => setShowPublicPassages((current) => !current)}>
            {locale === 'zh' ? '选择可公开原文片段' : 'Choose passages for public disclosure'}
          </button>
          {showPublicPassages ? (
            <PublicSearchInputPicker
              locale={locale}
              value={publicSpans}
              onChange={(next) => {
                setPublicSpans(next);
                commandId.current = crypto.randomUUID();
              }}
            />
          ) : null}
          <label>
            {locale === 'zh' ? '保留方式' : 'Retention'}
            <select
              value={retention}
              onChange={(event) => {
                setRetention(event.target.value as typeof retention);
                commandId.current = crypto.randomUUID();
              }}
            >
              <option value="METADATA_ONLY">{locale === 'zh' ? '仅元数据' : 'Metadata only'}</option>
              <option value="EXCERPT">{locale === 'zh' ? '可读摘录，最多 30 天' : 'Readable excerpt, up to 30 days'}</option>
            </select>
          </label>
          <label>
            {locale === 'zh'
              ? '请用自己的话明确批准上述公开查询、Tavily 目的地和抓取范围'
              : 'In your own words, approve the public queries, Tavily destination and fetch scope'}
            <textarea
              value={approvalText}
              onChange={(event) => {
                setApprovalText(event.target.value);
                commandId.current = crypto.randomUUID();
              }}
            />
          </label>
          <button
            type="button"
            disabled={
              busy ||
              !settings?.p5Enabled ||
              !settings.automaticSearchEnabled ||
              !preconditions?.profileReady ||
              gapKinds.length === 0 ||
              approvalText.trim().length === 0
            }
            onClick={() => void approve()}
          >
            {locale === 'zh' ? '保存独立授权' : 'Save separate authorization'}
          </button>
        </div>
      )}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
