import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { translate as t } from '../../i18n';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import { useSession } from '../../session/SessionProvider';
import { deriveSystemHealth, SYSTEM_HEALTH_LABELS, SYSTEM_HEALTH_TONES } from '../../session/system-health';
import { pathForRoute } from '../../app/route-registry';
import { StatusBadge } from '../../components/StatusBadge';
import { GardenIllustration, type GardenGrowthKey } from './GardenIllustration';
import styles from './garden.module.css';

interface GrowthDetail {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly state: string;
  readonly scope: string;
  readonly evidence: string;
  readonly next: string;
  readonly boundary: string;
}

export function GardenExperience({ eyebrow }: { eyebrow: string }) {
  const { session } = useSession();
  const { resolvedTheme, resolvedMotion } = useUiPreferences();
  const [selected, setSelected] = useState<GardenGrowthKey>('source');
  const [manualPause, setManualPause] = useState(false);
  const locale = session?.userControl.locale ?? 'en';

  if (session === null) return null;

  const currentProject = session.projects.find(
    (project) => project.projectId === session.userControl.defaultProjectId,
  );
  const projectName = currentProject?.name ?? (locale === 'zh' ? '当前 Project' : 'Current project');
  const cognition = session.diagnostics.cognition;
  const formingCount = cognition.pendingOperations + cognition.processingOperations;
  const activeAgents = session.agents.filter((agent) => agent.observed.state === 'CONNECTED').length;
  const attentionCount = session.needsAttention.length;
  const activeUses = session.dataUses.reduce(
    (count, dataUse) => count + dataUse.grants.filter((grant) => grant.state === 'active').length,
    0,
  );
  const health = deriveSystemHealth(session);
  const heroKeys = resolvedTheme === 'moon'
    ? (['gardenMoonLine1', 'gardenMoonLine2'] as const)
    : (['gardenDawnLine1', 'gardenDawnLine2'] as const);
  const paused = manualPause || resolvedMotion === 'reduced';

  const nodes = useMemo(() => [
    {
      key: 'source' as const,
      step: '01 · ROOTS',
      title: locale === 'zh' ? '授权来源' : 'Allowed sources',
      detail: locale === 'zh' ? `${activeUses} 项有效用途` : `${activeUses} active data uses`,
      value: activeUses,
    },
    {
      key: 'candidate' as const,
      step: '02 · BUDS',
      title: locale === 'zh' ? '候选认知' : 'Candidate cognition',
      detail: locale === 'zh' ? '等待证据与确认' : 'Awaiting evidence & review',
      value: formingCount,
    },
    {
      key: 'active' as const,
      step: '03 · BLOOM',
      title: locale === 'zh' ? '活跃认知' : 'Active cognition',
      detail: locale === 'zh' ? '可追溯、可撤销' : 'Traceable & reversible',
      value: cognition.technical.coveredSegments,
    },
    {
      key: 'influence' as const,
      step: '04 · LIGHT',
      title: 'AllowedInfluence',
      detail: locale === 'zh' ? '仅在批准范围内' : 'Approved scope only',
      value: activeUses,
    },
  ], [activeUses, cognition.technical.coveredSegments, formingCount, locale]);

  const growth: Readonly<Record<GardenGrowthKey, GrowthDetail>> = {
    source: {
      eyebrow: 'SOURCE NODE',
      title: locale === 'zh' ? '授权来源' : 'Allowed sources',
      description: locale === 'zh' ? '只有仍在授权范围内的本地来源，才会进入新的 Run。' : 'Only local sources inside an active permission may enter a new Run.',
      state: t(SYSTEM_HEALTH_LABELS[health], locale),
      scope: projectName,
      evidence: locale === 'zh' ? `${activeUses} 项有效 DataUse` : `${activeUses} active DataUse grants`,
      next: locale === 'zh' ? 'Agent 可按许可读取与摘要' : 'Agent may read and summarize when allowed',
      boundary: locale === 'zh' ? '来源存在不等于任何 Agent 都可使用；DataUsePermission 仍需单独判断。' : 'A source existing never means every Agent may use it; DataUsePermission is evaluated separately.',
    },
    candidate: {
      eyebrow: 'CANDIDATE NODE',
      title: locale === 'zh' ? '候选认知' : 'Candidate cognition',
      description: locale === 'zh' ? '证据、目标、解释和权限均可见，尚未完成的认知不会伪装成结论。' : 'Evidence, target, interpretation and permission remain visible; incomplete cognition is never presented as settled.',
      state: formingCount === 0 ? t('statusHealthy', locale) : t('statusInProgress', locale),
      scope: projectName,
      evidence: locale === 'zh' ? `${formingCount} 项正在形成` : `${formingCount} forming operations`,
      next: locale === 'zh' ? '在认知工坊检查形成过程' : 'Inspect formation in Cognition Workshop',
      boundary: locale === 'zh' ? '失败、冲突与等待证据会保留原状态，不会被界面合并为成功。' : 'Failures, conflicts and evidence waits retain their actual state and never collapse into success.',
    },
    active: {
      eyebrow: 'COGNITION NODE',
      title: locale === 'zh' ? '活跃认知' : 'Active cognition',
      description: locale === 'zh' ? '认知蜂巢只是 Cognition owner 的阅读投影；点击可回到形成操作与精确证据。' : 'The Hive is only a reading projection of the Cognition owner; each item traces back to its operation and exact evidence.',
      state: t('statusHealthy', locale),
      scope: projectName,
      evidence: locale === 'zh' ? `${cognition.technical.coveredSegments} 个已覆盖片段` : `${cognition.technical.coveredSegments} covered segments`,
      next: locale === 'zh' ? '进入蜂巢检查关系' : 'Inspect relations in the Hive',
      boundary: locale === 'zh' ? '蜂巢、全文索引和 DisplayCache 都不是权限、删除或修订真值。' : 'Hive, full-text index and DisplayCache are never permission, deletion or revision truth.',
    },
    influence: {
      eyebrow: 'ALLOWED INFLUENCE',
      title: 'AllowedInfluence',
      description: locale === 'zh' ? '影响只在批准的 Agent、目的、Project 与时间边界内发生。' : 'Influence occurs only inside the approved Agent, purpose, project and temporal boundaries.',
      state: activeUses === 0 ? t('statusLimited', locale) : t('statusHealthy', locale),
      scope: projectName,
      evidence: locale === 'zh' ? `${activeUses} 项有效用途` : `${activeUses} active data uses`,
      next: locale === 'zh' ? '在数据与隐私中管理许可' : 'Manage permission in Data & Privacy',
      boundary: locale === 'zh' ? '连接、授权、RunStop 与 Delete 是四个不同动作。' : 'Connection, permission, RunStop and Delete are four distinct actions.',
    },
  };
  const detail = growth[selected];

  return (
    <div className={styles.heroGrid} data-page-eyebrow={eyebrow}>
      <section
        className={styles.welcomeCard}
        aria-label={`${locale === 'zh' ? '系统健康' : 'System health'}: ${t(SYSTEM_HEALTH_LABELS[health], locale)}`}
      >
        <div className={styles.nightSky} aria-hidden="true"><span className={styles.moon} /><span className={styles.starfield} /></div>
        <div className={styles.welcomeCopy}>
          <StatusBadge tone={SYSTEM_HEALTH_TONES[health]}>{t(SYSTEM_HEALTH_LABELS[health], locale)}</StatusBadge>
          <h1 data-garden-hero>
            <span data-garden-hero-line>{t(heroKeys[0], locale)}</span>
            <span data-garden-hero-line>{t(heroKeys[1], locale)}</span>
          </h1>
          <p>
            {locale === 'zh'
              ? `${projectName} 中有 ${formingCount} 条认知正在整理，${activeAgents} 个 Agent 活跃；${attentionCount} 项需要你处理。`
              : `In ${projectName}, ${formingCount} cognition items are forming, ${activeAgents} Agents are active, and ${attentionCount} items need attention.`}
          </p>
        </div>
        <div className={styles.metricStrip} data-garden-hero-metrics aria-label={locale === 'zh' ? '摘要指标' : 'Summary metrics'}>
          <div><b>{formingCount}</b><span>{locale === 'zh' ? '生长中的认知' : 'Cognition in formation'}</span></div>
          <div><b>{activeAgents}</b><span>{locale === 'zh' ? '活跃 Agent' : 'Active Agents'}</span></div>
          <div><b>{attentionCount}</b><span>{locale === 'zh' ? '需要你处理' : 'Needs your attention'}</span></div>
        </div>
        <div className={styles.morningNote}>
          <span aria-hidden="true">i</span>
          <div><b>{locale === 'zh' ? '花园只展示已获准的生长' : 'The garden shows approved growth only'}</b><small>{locale === 'zh' ? '未获授权的新用途只会显示为等待确认，不会被动画暗示为已经执行。' : 'An unapproved new purpose appears only as awaiting review; motion never implies it already happened.'}</small></div>
        </div>
      </section>

      <section className={styles.ecosystemCard} aria-labelledby="cognition-growth-heading">
        <header className={styles.ecosystemHead}>
          <div><p>COGNITION GARDEN ECOLOGY</p><h2 id="cognition-growth-heading">{t('cognitionFlowTitle', locale)}</h2><span>{locale === 'zh' ? '花朵是认知节点；蜜蜂代表 Agent / Run，蝴蝶代表获准影响。路径不画线，只由飞行方向轻轻暗示。' : 'Flowers are cognition nodes. Bees represent Agent / Run, butterflies represent approved influence; flight direction supplies a gentle cue without connector lines.'}</span></div>
          <button type="button" className={styles.motionToggle} aria-pressed={manualPause} disabled={resolvedMotion === 'reduced'} onClick={() => setManualPause((value) => !value)}>{paused ? (locale === 'zh' ? '继续动效' : 'Resume motion') : (locale === 'zh' ? '暂停动效' : 'Pause motion')}</button>
        </header>
        <div className={styles.ecosystemLayout}>
          <GardenIllustration locale={locale} nodes={nodes} selected={selected} paused={paused} attentionCount={attentionCount} theme={resolvedTheme} onSelect={setSelected} />
          <aside className={styles.growthDetail} aria-live="polite">
            <span className={styles.eyebrow}>{detail.eyebrow}</span>
            <h3>{detail.title}</h3>
            <p>{detail.description}</p>
            <dl>
              <div><dt>State</dt><dd>{detail.state}</dd></div>
              <div><dt>Scope</dt><dd>{detail.scope}</dd></div>
              <div><dt>Evidence</dt><dd>{detail.evidence}</dd></div>
              <div><dt>Next</dt><dd>{detail.next}</dd></div>
            </dl>
            <div className={styles.boundaryNote}>{detail.boundary}</div>
          </aside>
        </div>
      </section>

      <div className={styles.homeLower}>
        <section className={styles.panel}>
          <h2>{locale === 'zh' ? '正在发生' : 'In motion'}</h2>
          <div className={styles.activityRow}><div><b>{locale === 'zh' ? '认知处理与覆盖' : 'Cognition processing and coverage'}</b><small>{formingCount} forming · {cognition.technical.coveredSegments} covered · {cognition.technical.holeSegments} holes</small></div><StatusBadge tone={formingCount === 0 ? 'healthy' : 'progress'}>{formingCount === 0 ? t('statusHealthy', locale) : t('statusInProgress', locale)}</StatusBadge></div>
          <div className={styles.activityRow}><div><b>{locale === 'zh' ? '形成过程保持可追溯' : 'Formation stays traceable'}</b><small>{cognition.failedOperations} failed · {cognition.conflictOperations} conflict</small></div><Link to={pathForRoute('workshop')}>{locale === 'zh' ? '查看形成过程' : 'View formation'}</Link></div>
        </section>
        <section className={styles.panel}>
          <h2>{t('needsAttentionTitle', locale)}</h2>
          {attentionCount === 0 ? <p className={styles.emptyAttention}>{locale === 'zh' ? '当前没有等待处理的事项。' : 'Nothing currently needs attention.'}</p> : <div className={styles.notice}><b>{session.needsAttention[0]?.code}</b><small>{session.needsAttention[0]?.detail}</small></div>}
          <Link className={styles.linkButton} to={pathForRoute('dataPrivacy')}>DataUsePermission</Link>
        </section>
      </div>
    </div>
  );
}
