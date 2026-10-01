import { NEEDS_ATTENTION_REGISTRY, type NeedsAttentionReasonEntry } from '@sapilume/core/needs-attention-contract';
import { type KeyboardEvent, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { userControlClient } from '../../api/user-control-client';
import { hasOpenDialog } from '../../components/Dialog';
import { LanguageSwitch } from '../../components/LanguageSwitch';
import { DiagnosticActivityInspectorContent } from '../../features/diagnostics/DiagnosticActivityInspectorContent';
import { NeedsAttentionInspectorContent } from '../../features/needs-attention/NeedsAttentionInspectorContent';
import { translate as t } from '../../i18n';
import { useInspector } from '../../inspector/InspectorProvider';
import { resolveInspectorEntity } from '../../inspector/inspector-model';
import { useUiPreferences } from '../../preferences/UiPreferencesProvider';
import { useSession } from '../../session/SessionProvider';
import { sessionCacheRevision, sessionIdentity } from '../../session/session-state';
import styles from './inspector.module.css';

const FOCUSABLE = [
  'button:not([disabled])',
  'a[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const SourceInspectorContent = lazy(() =>
  import('../../features/sources/SourceInspectorContent').then((module) => ({
    default: module.SourceInspectorContent,
  })),
);
const AgentInspectorContent = lazy(() =>
  import('../../features/agents/AgentInspectorContent').then((module) => ({
    default: module.AgentInspectorContent,
  })),
);
const RunInspectorContent = lazy(() =>
  import('../../features/agents/RunInspectorContent').then((module) => ({
    default: module.RunInspectorContent,
  })),
);
const WorkshopInspectorContent = lazy(() =>
  import('../../features/cognition-workshop/WorkshopInspectorContent').then((module) => ({
    default: module.WorkshopInspectorContent,
  })),
);
const CapabilityInspectorContent = lazy(() =>
  import('../../features/cognition-workshop/CapabilityInspectorContent').then((module) => ({ default: module.CapabilityInspectorContent })),
);
const CognitionInspectorContent = lazy(() =>
  import('../../features/cognition-hive/CognitionInspectorContent').then((module) => ({
    default: module.CognitionInspectorContent,
  })),
);

export function InspectorPanel() {
  const { descriptor, closeInspector } = useInspector();
  const { session, replaceUserControl } = useSession();
  const { resolvedTheme, setThemePreference } = useUiPreferences();
  const closeButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const [languageBusy, setLanguageBusy] = useState(false);
  const [languageError, setLanguageError] = useState<unknown | null>(null);
  const locale = session?.userControl.locale ?? 'en';
  const runAuthorityRevision = sessionCacheRevision(session, 'hive');
  const entity = useMemo(() => (session === null || descriptor === null ? null : resolveInspectorEntity(session, descriptor)), [descriptor, session]);

  useEffect(() => {
    if (descriptor === null) {
      return;
    }
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !hasOpenDialog(panel.current)) {
        event.preventDefault();
        closeInspector();
      }
    };
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', closeOnEscape);
    const focusFrame = requestAnimationFrame(() => closeButton.current?.focus());
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', closeOnEscape);
      cancelAnimationFrame(focusFrame);
    };
  }, [closeInspector, descriptor]);

  if (descriptor === null || session === null) {
    return null;
  }

  const title = (() => {
    if (descriptor?.kind === 'source') return t('sourcesTitle', locale);
    if (descriptor?.kind === 'cognition-operation') return t('workshopTitle', locale);
    if (descriptor?.kind === 'cognition') return t('hiveTitle', locale);
    if (descriptor?.kind === 'capability-execution') return locale === 'zh' ? '分析步骤' : 'Analysis steps';
    if (descriptor?.kind === 'agent-run') return locale === 'zh' ? '任务详情' : 'Run details';
    if (entity?.kind === 'agent') {
      return `${entity.value.displayName} ${t('inspectorDetailsSuffix', locale)}`;
    }
    if (entity?.kind === 'needs-attention') {
      const entry = (NEEDS_ATTENTION_REGISTRY as Record<string, NeedsAttentionReasonEntry>)[entity.value.code]?.[locale];
      return entry?.title ?? t('needsAttentionDetailsTitle', locale);
    }
    if (entity?.kind === 'diagnostic-activity') {
      return t('activityDetailsTitle', locale);
    }
    return t('inspectorUnavailableTitle', locale);
  })();

  const keepFocusInside = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab' || hasOpenDialog(panel.current)) {
      return;
    }
    const focusable = Array.from(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    if (focusable.length === 0) {
      event.preventDefault();
      closeButton.current?.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  const changeLocale = async (nextLocale: 'zh' | 'en') => {
    setLanguageBusy(true);
    setLanguageError(null);
    try {
      replaceUserControl(await userControlClient.chooseLocale(nextLocale));
    } catch (error) {
      setLanguageError(() => error);
    } finally {
      setLanguageBusy(false);
    }
  };

  return (
    <div
      className={styles.scrim}
      data-inspector-scrim
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          closeInspector();
        }
      }}
    >
      <aside ref={panel} className={styles.panel} role="dialog" aria-modal="true" aria-labelledby="inspector-title" onKeyDown={keepFocusInside}>
        <header className={styles.header}>
          <div className={styles.titleBlock}>
            <p>{t('inspectorEyebrow', locale)}</p>
            <h2 id="inspector-title">{title}</h2>
          </div>
          <button ref={closeButton} type="button" className={styles.closeButton} aria-label={t('inspectorClose', locale)} onClick={closeInspector}>
            <span aria-hidden="true">×</span>
          </button>
          <div className={styles.globalControls}>
            <LanguageSwitch locale={locale} disabled={languageBusy} onSelect={(next) => void changeLocale(next)} />
            <button type="button" aria-label={t('settingsThemeLabel', locale)} onClick={() => setThemePreference(resolvedTheme === 'dawn' ? 'moon' : 'dawn')}>
              <span aria-hidden="true">{resolvedTheme === 'dawn' ? '☼' : '☾'}</span>
            </button>
          </div>
          {languageError === null ? null : <p role="alert">{commandErrorText(languageError, locale)}</p>}
        </header>
        <div className={styles.body}>
          <Suspense fallback={<p role="status">{t('loading', locale)}</p>}>
            {entity?.kind === 'agent' ? (
              <AgentInspectorContent agent={entity.value} locale={locale} dataUses={session.dataUses} />
            ) : descriptor.kind === 'agent-run' ? (
              <RunInspectorContent
                runId={descriptor.id}
                locale={locale}
                authorityRevision={runAuthorityRevision}
                interactionIdentity={sessionIdentity(session)}
              />
            ) : entity?.kind === 'needs-attention' ? (
              <NeedsAttentionInspectorContent issue={entity.value} locale={locale} onDismissed={closeInspector} />
            ) : entity?.kind === 'diagnostic-activity' ? (
              <DiagnosticActivityInspectorContent activity={entity.value} locale={locale} />
            ) : descriptor.kind === 'source' ? (
              <SourceInspectorContent
                sourceId={descriptor.id}
                {...(descriptor.evidenceSpanId === undefined ? {} : { evidenceSpanId: descriptor.evidenceSpanId })}
              />
            ) : descriptor.kind === 'cognition-operation' ? (
              <WorkshopInspectorContent operationId={descriptor.id} />
            ) : descriptor.kind === 'capability-execution' ? (
              <CapabilityInspectorContent executionId={descriptor.id} locale={locale} />
            ) : descriptor.kind === 'cognition' ? (
              <CognitionInspectorContent cognitionId={descriptor.id} />
            ) : (
              <div className={styles.unavailable}>
                <p>{t('inspectorUnavailableBody', locale)}</p>
              </div>
            )}
          </Suspense>
        </div>
      </aside>
    </div>
  );
}
