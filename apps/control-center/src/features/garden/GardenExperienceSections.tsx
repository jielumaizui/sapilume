import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import { Link } from 'react-router';
import { pathForRoute } from '../../app/route-paths';
import { StatusBadge } from '../../components/StatusBadge';
import { translate as t } from '../../i18n';
import { QUALITY_FINDING_LABELS } from '../../i18n/cognition-quality';
import { NEEDS_ATTENTION_REGISTRY } from '@sapilume/core/needs-attention-contract';
import type { SystemHealthTone } from '../../session/system-health';
import { GardenIllustration } from './GardenIllustration';
import type { GardenGrowthDetail, GardenGrowthKey, GardenNode } from './garden-growth';
import styles from './garden.module.css';

export function GardenHero(input: {
  readonly locale: 'zh' | 'en';
  readonly healthLabel: string;
  readonly healthTone: SystemHealthTone;
  readonly heroKeys: readonly ['gardenDawnLine1' | 'gardenMoonLine1', 'gardenDawnLine2' | 'gardenMoonLine2'];
  readonly spaceName: string;
  readonly formingCount: number;
  readonly activeAgents: number;
  readonly attentionCount: number;
}) {
  const { locale } = input;
  return (
    <section className={styles.welcomeCard} aria-label={`${locale === 'zh' ? '系统健康' : 'System health'}: ${input.healthLabel}`}>
      <div className={styles.nightSky} aria-hidden="true">
        <span className={styles.moon} />
        <span className={styles.starfield} />
      </div>
      <div className={styles.welcomeCopy}>
        <StatusBadge tone={input.healthTone}>{input.healthLabel}</StatusBadge>
        <h1 data-garden-hero>
          <span data-garden-hero-line>{t(input.heroKeys[0], locale)}</span>
          <span data-garden-hero-line>{t(input.heroKeys[1], locale)}</span>
        </h1>
        <p>
          {locale === 'zh'
            ? `${input.spaceName}中有 ${input.formingCount} 条认知正在整理，${input.activeAgents} 个 Agent 活跃；${input.attentionCount} 项需要你处理。`
            : [
                `In ${input.spaceName}, ${input.formingCount} cognition items are forming,`,
                `${input.activeAgents} Agents are active, and ${input.attentionCount} items need attention.`,
              ].join(' ')}
        </p>
      </div>
      <div className={styles.metricStrip} data-garden-hero-metrics aria-label={locale === 'zh' ? '摘要指标' : 'Summary metrics'}>
        <div>
          <b>{input.formingCount}</b>
          <span>{locale === 'zh' ? '生长中的认知' : 'Cognition in formation'}</span>
        </div>
        <div>
          <b>{input.activeAgents}</b>
          <span>{locale === 'zh' ? '活跃 Agent' : 'Active Agents'}</span>
        </div>
        <div>
          <b>{input.attentionCount}</b>
          <span>{locale === 'zh' ? '需要你处理' : 'Needs your attention'}</span>
        </div>
      </div>
      <div className={styles.morningNote}>
        <span aria-hidden="true">i</span>
        <div>
          <b>{locale === 'zh' ? '花园只展示已获准的生长' : 'The garden shows approved growth only'}</b>
          <small>
            {locale === 'zh'
              ? '未获授权的新用途只会显示为等待确认，不会被动画暗示为已经执行。'
              : 'An unapproved new purpose appears only as awaiting review; motion never implies it already happened.'}
          </small>
        </div>
      </div>
    </section>
  );
}

export function GardenEcosystem(input: {
  readonly locale: 'zh' | 'en';
  readonly motion: 'full' | 'reduced';
  readonly theme: 'dawn' | 'moon';
  readonly manualPause: boolean;
  readonly paused: boolean;
  readonly nodes: readonly GardenNode[];
  readonly selected: GardenGrowthKey;
  readonly detail: GardenGrowthDetail;
  readonly attentionCount: number;
  readonly onPauseChange: (paused: boolean) => void;
  readonly onSelect: (key: GardenGrowthKey) => void;
}) {
  const { locale } = input;
  return (
    <section className={styles.ecosystemCard} aria-labelledby="cognition-growth-heading">
      <header className={styles.ecosystemHead}>
        <div>
          <p>COGNITION GARDEN ECOLOGY</p>
          <h2 id="cognition-growth-heading">{t('cognitionFlowTitle', locale)}</h2>
          <span>
            {locale === 'zh'
              ? '花朵是认知节点；蜜蜂代表 Agent / Run，蝴蝶代表获准影响。路径不画线，只由飞行方向轻轻暗示。'
              : [
                  'Flowers are cognition nodes. Bees represent Agent / Run, butterflies represent approved influence;',
                  'flight direction supplies a gentle cue without connector lines.',
                ].join(' ')}
          </span>
        </div>
        {input.motion === 'reduced' ? (
          <span role="status">{locale === 'zh' ? '已按动效偏好静止显示' : 'Motion is reduced by preference'}</span>
        ) : (
          <button type="button" className={styles.motionToggle} aria-pressed={input.manualPause} onClick={() => input.onPauseChange(!input.manualPause)}>
            {input.manualPause ? (locale === 'zh' ? '继续动效' : 'Resume motion') : locale === 'zh' ? '暂停动效' : 'Pause motion'}
          </button>
        )}
      </header>
      <div className={styles.ecosystemLayout}>
        <GardenIllustration
          locale={locale}
          nodes={input.nodes}
          selected={input.selected}
          paused={input.paused}
          attentionCount={input.attentionCount}
          theme={input.theme}
          onSelect={input.onSelect}
        />
        <aside className={styles.growthDetail} aria-live="polite">
          <span className={styles.eyebrow}>{input.detail.eyebrow}</span>
          <h3>{input.detail.title}</h3>
          <p>{input.detail.description}</p>
          <dl>
            <div>
              <dt>State</dt>
              <dd>{input.detail.state}</dd>
            </div>
            <div>
              <dt>Scope</dt>
              <dd>{input.detail.scope}</dd>
            </div>
            <div>
              <dt>Evidence</dt>
              <dd>{input.detail.evidence}</dd>
            </div>
            <div>
              <dt>Next</dt>
              <dd>{input.detail.next}</dd>
            </div>
          </dl>
          <div className={styles.boundaryNote}>{input.detail.boundary}</div>
        </aside>
      </div>
    </section>
  );
}

export function GardenLowerPanels({
  session,
  locale,
  formingCount,
}: {
  readonly session: ControlCenterSession;
  readonly locale: 'zh' | 'en';
  readonly formingCount: number;
}) {
  const cognition = session.diagnostics.cognition;
  const attentionCount = session.needsAttention.totalCount;
  const firstIssue = session.needsAttention.issues[0];
  const firstQuality = firstIssue?.target?.kind === 'COGNITION_QUALITY_FINDING' ? firstIssue.target : null;
  const firstGuidance = firstIssue === undefined ? null : NEEDS_ATTENTION_REGISTRY[firstIssue.code as keyof typeof NEEDS_ATTENTION_REGISTRY]?.[locale];
  return (
    <div className={styles.homeLower}>
      <section className={styles.panel}>
        <h2>{locale === 'zh' ? '正在发生' : 'In motion'}</h2>
        <div className={styles.activityRow}>
          <div>
            <b>{locale === 'zh' ? '认知处理与覆盖' : 'Cognition processing and coverage'}</b>
            <small>
              {locale === 'zh'
                ? `${formingCount} 项处理中 · ${cognition.technical.coveredSegments} 段已覆盖 · ${cognition.technical.holeSegments} 处缺口`
                : `${formingCount} forming · ${cognition.technical.coveredSegments} covered · ${cognition.technical.holeSegments} holes`}
            </small>
          </div>
          <StatusBadge tone={formingCount === 0 ? 'healthy' : 'progress'}>
            {formingCount === 0 ? t('statusHealthy', locale) : t('statusInProgress', locale)}
          </StatusBadge>
        </div>
        <div className={styles.activityRow}>
          <div>
            <b>{locale === 'zh' ? '形成过程保持可追溯' : 'Formation stays traceable'}</b>
            <small>
              {locale === 'zh'
                ? `${cognition.failedOperations} 项失败 · ${cognition.conflictOperations} 项冲突`
                : `${cognition.failedOperations} failed · ${cognition.conflictOperations} conflict`}
            </small>
          </div>
          <Link to={pathForRoute('workshop')}>{locale === 'zh' ? '查看形成过程' : 'View formation'}</Link>
        </div>
      </section>
      <section className={styles.panel}>
        <h2>{t('needsAttentionTitle', locale)}</h2>
        {attentionCount === 0 ? (
          <p className={styles.emptyAttention}>{locale === 'zh' ? '当前没有等待处理的事项。' : 'Nothing currently needs attention.'}</p>
        ) : (
          <div className={styles.notice}>
            <b>
              {firstQuality === null ? (firstGuidance?.impact ?? t('needsAttentionTitle', locale)) : QUALITY_FINDING_LABELS[firstQuality.findingKind][locale]}
            </b>
            <small>{firstQuality === null ? (firstGuidance?.action ?? t('issueActionUnknown', locale)) : t('qualityOpenWorkshop', locale)}</small>
          </div>
        )}
        <Link className={styles.linkButton} to={pathForRoute('dataPrivacy')}>
          {locale === 'zh' ? '管理数据使用许可' : 'Manage data-use permissions'}
        </Link>
      </section>
    </div>
  );
}
