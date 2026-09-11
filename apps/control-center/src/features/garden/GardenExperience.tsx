import { hasAgentProvider } from '@sapilume/core/agent-connection-contract';
import type { GardenSummaryResponse } from '@sapilume/core/control-center/discovery-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { discoveryClient } from '../../api/discovery-client';
import { globalReadState } from '../../display-cache/global-read-state';
import { sessionCacheRevision } from '../../session/session-state';
import { useReadModelConvergence } from '../../display-cache/use-read-model-convergence';
import { translate as t } from '../../i18n';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import { useSession } from '../../session/SessionProvider';
import { deriveSystemHealth, SYSTEM_HEALTH_LABELS, SYSTEM_HEALTH_TONES } from '../../session/system-health';
import { GardenEcosystem, GardenHero, GardenLowerPanels } from './GardenExperienceSections';
import styles from './garden.module.css';
import { type GardenGrowthKey, gardenGrowthDetails, gardenNodes } from './garden-growth';

export function GardenExperience({ eyebrow }: { eyebrow: string }) {
  const { session } = useSession();
  const { resolvedTheme, resolvedMotion } = useUiPreferences();
  const [selected, setSelected] = useState<GardenGrowthKey>('source');
  const [manualPause, setManualPause] = useState(() => {
    try {
      return window.localStorage.getItem('sapilume.garden.manual-pause.v1') === '1';
    } catch {
      return false;
    }
  });
  const [summarySnapshot, setSummary] = useState<{ revision: string; value: GardenSummaryResponse } | null>(null);
  const [summaryFailure, setSummaryError] = useState<{ revision: string; value: unknown } | null>(null);
  const [summaryBusy, setSummaryBusy] = useState(false);
  const revision = sessionCacheRevision(session, 'garden');
  const summary = summarySnapshot?.revision === revision ? summarySnapshot.value : null;
  const summaryError = summaryFailure?.revision === revision ? summaryFailure.value : null;
  const convergence = useReadModelConvergence(summary?.readModel.readiness ?? null, summaryBusy, revision);
  const locale = session?.userControl.locale ?? 'en';

  useEffect(() => {
    void convergence.revision;
    if (!convergence.visible) {
      setSummaryBusy(false);
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    setSummaryBusy(true);
    setSummaryError(null);
    void discoveryClient
      .gardenSummary(controller.signal)
      .then(
        (next) => active && setSummary({ revision, value: next }),
        (failure) => active && !controller.signal.aborted && setSummaryError({ revision, value: failure }),
      )
      .finally(() => active && setSummaryBusy(false));
    return () => {
      active = false;
      controller.abort();
    };
  }, [convergence.revision, convergence.visible, revision]);
  useEffect(() => {
    try {
      window.localStorage.setItem('sapilume.garden.manual-pause.v1', manualPause ? '1' : '0');
    } catch {
      /* Manual pause remains active for this page lifetime. */
    }
  }, [manualPause]);

  if (session === null) return null;
  const readState = globalReadState({ data: summary, queryError: summaryError, rowCount: 1 });
  if (readState.kind === 'loading') return <p role="status">{t('loading', locale)}</p>;
  if (readState.kind === 'failed') return <p role="alert">{commandErrorText(readState.error, locale)}</p>;

  const currentSummary = readState.data;
  const spaceName = locale === 'zh' ? '全局认知空间' : 'the global cognition space';
  const health = deriveSystemHealth(session);
  const healthLabel = t(SYSTEM_HEALTH_LABELS[health], locale);
  const formingCount = currentSummary.formingOperations;
  const activeAgents = session.agents.filter((agent) => hasAgentProvider(agent) && agent.provider.observed.state === 'CONNECTED').length;
  const attentionCount = session.needsAttention.totalCount;
  const nodes = gardenNodes(currentSummary, locale);
  const growth = gardenGrowthDetails({
    summary: currentSummary,
    locale,
    spaceName,
    healthLabel,
    healthyLabel: t('statusHealthy', locale),
    inProgressLabel: t('statusInProgress', locale),
    limitedLabel: t('statusLimited', locale),
  });

  return (
    <div className={styles.heroGrid} data-page-eyebrow={eyebrow} data-read-state={readState.kind}>
      {readState.kind === 'updating' || readState.kind === 'degraded' ? (
        <p role="status">
          {locale === 'zh'
            ? `花园摘要${readState.kind === 'updating' ? '正在更新' : '部分可用'}，当前显示最近完成的数据；待处理 ${currentSummary.readModel.backlogCount} 项。`
            : [
                `The Garden summary is ${readState.kind === 'updating' ? 'updating' : 'partially available'};`,
                `the latest completed data is shown with ${currentSummary.readModel.backlogCount} item(s) pending.`,
              ].join(' ')}
        </p>
      ) : null}
      <GardenHero
        locale={locale}
        healthLabel={healthLabel}
        healthTone={SYSTEM_HEALTH_TONES[health]}
        heroKeys={resolvedTheme === 'moon' ? ['gardenMoonLine1', 'gardenMoonLine2'] : ['gardenDawnLine1', 'gardenDawnLine2']}
        spaceName={spaceName}
        formingCount={formingCount}
        activeAgents={activeAgents}
        attentionCount={attentionCount}
      />
      <GardenEcosystem
        locale={locale}
        motion={resolvedMotion}
        theme={resolvedTheme}
        manualPause={manualPause}
        paused={manualPause || resolvedMotion === 'reduced'}
        nodes={nodes}
        selected={selected}
        detail={growth[selected]}
        attentionCount={attentionCount}
        onPauseChange={setManualPause}
        onSelect={setSelected}
      />
      <GardenLowerPanels session={session} locale={locale} formingCount={formingCount} />
    </div>
  );
}
