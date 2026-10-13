import {
  AUTONOMY_RECOMMENDED_BUDGET,
  type AutonomyEnvelope,
  type AutonomySetupView,
  modelPurposesForProfileRole,
} from '@sapilume/core/control-center/autonomy-contract';
import type { ModelProfileView } from '@sapilume/core/control-center/user-control-contract';
import { useCallback, useEffect, useState } from 'react';
import { autonomyClient } from '../../api/autonomy-client';
import { commandErrorText } from '../../api/command-error';
import { modelProfileClient } from '../../api/model-profile-client';
import type { Locale } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import { AutonomySourceScope } from './AutonomySourceScope';
import styles from './autonomy-setup.module.css';
import { ModelRolesPanel } from './ModelRolesPanel';

const initialEnvelope = (): AutonomyEnvelope => ({
  version: 'autonomy-envelope-v1',
  sourceScope: { kind: 'ALL_CURRENT_AND_FUTURE' },
  agentRegistrationIds: [],
  models: [],
  capabilityLearning: false,
  useQualifiedCapabilities: false,
  automaticActivation: false,
  publicSearchAuthorization: null,
  ...AUTONOMY_RECOMMENDED_BUDGET,
});

export function AutonomySetupPanel({ locale }: { readonly locale: Locale }) {
  const { session, refresh } = useSession();
  const [view, setView] = useState<AutonomySetupView | null>(null);
  const [draft, setDraft] = useState<AutonomyEnvelope>(() => ({
    ...initialEnvelope(),
    agentRegistrationIds: session?.agents.flatMap((agent) => (agent.provider?.preference === 'enabled' ? [agent.provider.agentRegistrationId] : [])) ?? [],
  }));
  const [mode, setMode] = useState<AutonomySetupView['mode']>('ARRANGE_ONLY');
  const [profiles, setProfiles] = useState<ModelProfileView[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const loadProfiles = useCallback(async (signal?: AbortSignal) => {
    const next = await modelProfileClient.modelProfilesOverview();
    if (signal?.aborted) return;
    setProfiles([next.llm.active, next.embedding.active, next.reranker.active].filter((item): item is ModelProfileView => item !== null));
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void autonomyClient.read(controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setView(value);
        setMode(value.mode);
        if (value.envelope !== null) setDraft(value.envelope);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    void loadProfiles(controller.signal).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure);
    });
    return () => controller.abort();
  }, [loadProfiles]);
  const change = (update: Partial<AutonomyEnvelope>) => {
    setDraft((current) => ({ ...current, ...update }));
    setConfirmed(false);
    setSaved(false);
  };
  const save = async () => {
    if (view === null || needsReview) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const value = await autonomyClient.configure({
        commandId: crypto.randomUUID(),
        expectedRevision: view.revision,
        expectedProgrammeRevision: view.programmeRevision,
        mode,
        envelope: draft,
      });
      setView(value);
      setDraft(value.envelope!);
      setConfirmed(false);
      setSaved(true);
      await refresh();
    } catch (failure) {
      setError(failure);
      setConfirmed(false);
      setNeedsReview(true);
    } finally {
      setBusy(false);
    }
  };
  if (session === null) return null;
  return (
    <section className={styles.panel} aria-labelledby="autonomy-heading">
      <h2 id="autonomy-heading">{locale === 'zh' ? '开始持续工作' : 'Start continuous work'}</h2>
      <p>
        {locale === 'zh'
          ? '自动整理获准材料、分析当前任务，并在额度内尝试学习分析方法。首次明确选择后开始工作；达到额度后暂停。'
          : 'Organize permitted materials, analyze tasks and learn methods within your limits. Choose the scope to start; pause at the budget.'}
      </p>
      <details>
        <summary>{locale === 'zh' ? '配置远程模型并进行合成验证' : 'Configure remote models and verify with synthetic data'}</summary>
        <ModelRolesPanel locale={locale} platform={session.platform} />
        <button type="button" onClick={() => void loadProfiles().catch(setError)}>
          {locale === 'zh' ? '刷新已激活模型' : 'Refresh active models'}
        </button>
      </details>
      <fieldset disabled={busy || view === null}>
        <legend>{locale === 'zh' ? '工作范围与自动程度' : 'Scope and autonomy'}</legend>
        <label>
          {locale === 'zh' ? '运行模式' : 'Mode'}
          <select
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as AutonomySetupView['mode']);
              setConfirmed(false);
              setSaved(false);
            }}
          >
            <option value="ARRANGE_ONLY">{locale === 'zh' ? '只整理' : 'Arrange only'}</option>
            <option value="BOUNDED_AUTO">{locale === 'zh' ? '有界自动（推荐）' : 'Bounded automatic (recommended)'}</option>
            <option value="LEARNING_PAUSED">{locale === 'zh' ? '暂停学习，保留已验证能力使用' : 'Pause learning; retain validated use'}</option>
          </select>
        </label>
        <AutonomySourceScope locale={locale} value={draft.sourceScope} onChange={(sourceScope) => change({ sourceScope })} disabled={busy} />
        <fieldset>
          <legend>
            {locale === 'zh' ? '采集原始历史与新对话，并向这些 Agent 交付认知' : 'Capture native history and new turns, and deliver cognition to these Agents'}
          </legend>
          {session.agents.map((agent) => {
            const id = agent.provider?.agentRegistrationId;
            if (id === undefined) return null;
            return (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={draft.agentRegistrationIds.includes(id)}
                  onChange={(event) =>
                    change({
                      agentRegistrationIds: event.target.checked
                        ? [...draft.agentRegistrationIds, id]
                        : draft.agentRegistrationIds.filter((item) => item !== id),
                    })
                  }
                />
                {agent.displayName}
              </label>
            );
          })}
        </fieldset>
        <fieldset>
          <legend>{locale === 'zh' ? '允许向所选模型发送范围内真实材料' : 'Allow selected models to process real materials in scope'}</legend>
          <p>
            {locale === 'zh'
              ? '用途包括整理、检索、问题分析、复盘与能力构建/验证。费用金额未知；按调用与 token 额度限制。'
              : 'Allow organization, retrieval, analysis, review and capability learning. Cost is unknown; calls and tokens are bounded.'}
          </p>
          {profiles.map((profile) => (
            <label key={profile.profileId}>
              <input
                type="checkbox"
                checked={draft.models.some((model) => model.role === profile.role)}
                onChange={(event) =>
                  change({
                    models: event.target.checked
                      ? [
                          ...draft.models.filter((model) => model.role !== profile.role),
                          {
                            role: profile.role,
                            profileId: profile.profileId,
                            generation: profile.generation,
                            purposes: [...modelPurposesForProfileRole(profile.role)],
                          },
                        ]
                      : draft.models.filter((model) => model.role !== profile.role),
                  })
                }
              />
              {profile.role} · {profile.modelId} · {profile.destination.host}
            </label>
          ))}
          {profiles.length === 0 ? (
            <p>{locale === 'zh' ? '等待配置并激活模型；材料可以先保存。' : 'Waiting for an active model; materials may be saved first.'}</p>
          ) : null}
        </fieldset>
        <label>
          <input
            type="checkbox"
            checked={draft.capabilityLearning}
            onChange={(event) => change({ capabilityLearning: event.target.checked, ...(event.target.checked ? {} : { automaticActivation: false }) })}
          />
          {locale === 'zh' ? '在额度内学习并验证分析方法' : 'Learn and validate analysis methods within budget'}
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.useQualifiedCapabilities}
            onChange={(event) => change({ useQualifiedCapabilities: event.target.checked, ...(event.target.checked ? {} : { automaticActivation: false }) })}
          />
          {locale === 'zh' ? '允许使用已合格能力' : 'Use qualified capabilities'}
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.automaticActivation}
            disabled={!draft.capabilityLearning || !draft.useQualifiedCapabilities}
            onChange={(event) => change({ automaticActivation: event.target.checked })}
          />
          {locale === 'zh' ? '自动启用通过全部验证的能力' : 'Automatically activate capabilities that pass all checks'}
        </label>
        <label>
          <input
            type="checkbox"
            checked={draft.publicSearchAuthorization !== null}
            disabled={view?.availablePublicSearchAuthorization == null && draft.publicSearchAuthorization === null}
            onChange={(event) => {
              const authorization = view?.availablePublicSearchAuthorization;
              change({
                publicSearchAuthorization:
                  event.target.checked && authorization != null
                    ? { authorizationId: authorization.authorizationId, generation: authorization.generation }
                    : null,
              });
            }}
          />
          {locale === 'zh' ? '按已批准的公开材料范围自动求证' : 'Automatically seek evidence within the approved public material scope'}
        </label>
        {view?.availablePublicSearchAuthorization == null ? (
          <p>
            {locale === 'zh'
              ? '先在外部搜索设置中配置服务、公开原文范围与独立授权；P5 的关闭选择仍会阻止自动搜索。'
              : 'Configure the search service, public passages and separate approval in search settings. Disabled P5 choices still block automatic search.'}
          </p>
        ) : (
          <p>
            {locale === 'zh'
              ? `已批准 ${view.availablePublicSearchAuthorization.declaredPublicSpanCount} 个公开片段；混合私有依据仍需逐条确认查询。`
              : `${view.availablePublicSearchAuthorization.declaredPublicSpanCount} public passages approved; private bases need exact confirmation.`}
          </p>
        )}
        <div className={styles.budgets}>
          {(['dailyModelCalls', 'dailyTokens', 'dailyComputeMs', 'dailyProactiveQuestions'] as const).map((key, index) => (
            <label key={key}>
              {
                (locale === 'zh'
                  ? ['每日学习调用', '每日学习 token', '每日纯计算毫秒', '每日非紧急主动提问']
                  : ['Daily learning calls', 'Daily learning tokens', 'Daily computation milliseconds', 'Daily proactive questions'])[index]
              }
              <input
                type="number"
                min={0}
                max={[20, 2_000_000, 3_600_000, 1][index]}
                value={draft[key]}
                onChange={(event) => change({ [key]: Number(event.target.value) })}
              />
            </label>
          ))}
        </div>
        <p>
          {locale === 'zh'
            ? `现役更严调用上限：${view?.effectiveDailyCalls ?? 0}。暂停不会清除能力；P5 的独立关闭选择继续生效。`
            : `Existing stricter call limit: ${view?.effectiveDailyCalls ?? 0}. Pause retains capabilities; independent P5 restrictions still apply.`}
        </p>
        {view === null ? null : (
          <div aria-label={locale === 'zh' ? '今日额度与实际用量' : 'Today’s quota and actual usage'}>
            <p>
              {locale === 'zh' ? '后台学习调用额度占用' : 'Background learning call slots used'}: {view.usage.learning.calls},{' '}
              {view.usage.learning.actualTokens ?? (locale === 'zh' ? '未知' : 'unknown')} token.{' '}
              {locale === 'zh' ? '纯计算额度占用' : 'Computation quota used'}: {view.usage.learning.computeMs} ms.{' '}
              {locale === 'zh' ? '预留 token' : 'Reserved tokens'}: {view.usage.learning.reservedTokens ?? (locale === 'zh' ? '未知' : 'unknown')}.
            </p>
            <p>
              {locale === 'zh' ? '主动任务' : 'User tasks'}: {view.usage.tasks.calls} {locale === 'zh' ? '次调用' : 'calls'},{' '}
              {view.usage.tasks.actualTokens ?? (locale === 'zh' ? '未知' : 'unknown')} token,{' '}
              {view.usage.tasks.computeMs ?? (locale === 'zh' ? '未知' : 'unknown')} ms.
            </p>
            <p>{locale === 'zh' ? '费用金额未知；按调用与 token 上限运行。' : 'Monetary cost is unknown; call and token limits apply.'}</p>
          </div>
        )}
        <label>
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          {locale === 'zh' ? '我确认以上来源、模型真实用途与额度' : 'I confirm these Sources, real-data model purposes and limits'}
        </label>
        <button
          type="button"
          disabled={needsReview || !confirmed || (draft.sourceScope.kind === 'SOURCE_SET' && draft.sourceScope.sourceIds.length === 0)}
          onClick={() => void save()}
        >
          {locale === 'zh' ? '保存并按选择工作' : 'Save and work within this scope'}
        </button>
      </fieldset>
      {view === null ? null : (
        <details>
          <summary>{locale === 'zh' ? '当前已保存设置' : 'Currently saved settings'}</summary>
          <p>
            {locale === 'zh' ? '运行模式：' : 'Mode: '}
            {view.mode === 'BOUNDED_AUTO'
              ? locale === 'zh'
                ? '有界自动'
                : 'Bounded automatic'
              : view.mode === 'ARRANGE_ONLY'
                ? locale === 'zh'
                  ? '只整理'
                  : 'Arrange only'
                : locale === 'zh'
                  ? '暂停学习'
                  : 'Learning paused'}
          </p>
          <p>
            {locale === 'zh' ? '每天调用 / token / 计算毫秒：' : 'Daily calls / tokens / computation ms: '}
            {view.envelope?.dailyModelCalls ?? 0} / {view.envelope?.dailyTokens ?? 0} / {view.envelope?.dailyComputeMs ?? 0}
          </p>
          <p>
            {locale === 'zh' ? '已选 Agent / 模型：' : 'Selected Agents / models: '}
            {view.envelope?.agentRegistrationIds.length ?? 0} / {view.envelope?.models.length ?? 0}
          </p>
        </details>
      )}
      {needsReview ? (
        <div role="status">
          <p>
            {locale === 'zh'
              ? '请先读取当前设置，核对后再确认保存。未保存的选择已保留。'
              : 'Read the current settings and review them before confirming another save. Your draft is preserved.'}
          </p>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void autonomyClient
                .read()
                .then((current) => {
                  setView(current);
                  setNeedsReview(false);
                  setConfirmed(false);
                  setError(null);
                }, setError)
                .finally(() => setBusy(false));
            }}
          >
            {locale === 'zh' ? '读取当前设置' : 'Read current settings'}
          </button>
        </div>
      ) : null}
      {saved ? <p role="status">{locale === 'zh' ? '选择与实际授权已一起保存。' : 'Choices and actual permissions were saved together.'}</p> : null}
      {error === null ? null : <p role="alert">{commandErrorText(error, locale)}</p>}
    </section>
  );
}
