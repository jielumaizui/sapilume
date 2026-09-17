import type { ConfigurationEntryView, ConfigurationRevisionView, F1ConfigurationKey } from '@sapilume/core/control-center/user-control-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { evolutionClient } from '../../api/evolution-client';
import { ApiCommandError } from '../../api/transport';
import { userControlClient } from '../../api/user-control-client';
import { translate as t } from '../../i18n';
import { assertConfigurationCatalogComplete, CONFIGURATION_PRESENTATIONS, type ConfigurationGroup } from './configuration-presentations';
import styles from './settings.module.css';

const GROUPS: readonly ConfigurationGroup[] = ['source', 'cognition', 'distillation', 'context', 'storage'];
const CONFIGURATION_HISTORY_PAGE_SIZE = 100;

interface ConfigurationHistoryPageState {
  readonly key: string;
  readonly revisions: readonly ConfigurationRevisionView[];
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly previousCursors: readonly (string | null)[];
}

const GROUP_LABELS: Record<ConfigurationGroup, Record<Locale, string>> = {
  source: { zh: '来源与文件', en: 'Sources & files' },
  cognition: { zh: '认知与模型', en: 'Cognition & model' },
  distillation: { zh: '提炼预算', en: 'Distillation budgets' },
  context: { zh: 'Context 投递', en: 'Context delivery' },
  storage: { zh: '存储提醒', en: 'Storage warning' },
};

function draftOf(entry: ConfigurationEntryView): string {
  return entry.savedValue === null ? '' : String(entry.savedValue);
}

function valueText(value: number | null, locale: Locale): string {
  return value === null ? t('settingsDistillAutoShort', locale) : String(value);
}

export function ConfigurationCatalogPanel({ locale }: { locale: Locale }) {
  const [entries, setEntries] = useState<readonly ConfigurationEntryView[] | null>(null);
  const [cognitionRetry, setCognitionRetry] = useState<{ effectiveMaxRounds: number; source: 'USER' | 'APPROVED_POLICY' } | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [historyPage, setHistoryPage] = useState<ConfigurationHistoryPageState | null>(null);
  const [historyKey, setHistoryKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [conflictKey, setConflictKey] = useState<string | null>(null);
  const historyKeyRef = useRef<string | null>(null);
  const historyRequest = useRef<AbortController | null>(null);
  const catalogRequest = useRef<AbortController | null>(null);
  const lifetime = useRef<object | null>(null);

  const applyCatalog = useCallback((next: readonly ConfigurationEntryView[]) => {
    assertConfigurationCatalogComplete(next);
    setEntries(next);
    setDrafts(Object.fromEntries(next.map((entry) => [entry.key, draftOf(entry)])));
    setConflictKey(null);
  }, []);

  const reload = useCallback(async () => {
    if (lifetime.current === null) return;
    catalogRequest.current?.abort();
    const controller = new AbortController();
    catalogRequest.current = controller;
    setCatalogLoading(true);
    setError(null);
    try {
      const [catalog, evolution] = await Promise.all([userControlClient.configurationCatalog(controller.signal), evolutionClient.overview(controller.signal)]);
      if (catalogRequest.current !== controller || controller.signal.aborted) return;
      applyCatalog(catalog);
      setCognitionRetry(evolution.cognitionRetry);
    } catch (failure) {
      if (catalogRequest.current === controller && !controller.signal.aborted) setError(() => failure);
    } finally {
      if (catalogRequest.current === controller) {
        catalogRequest.current = null;
        setCatalogLoading(false);
      }
    }
  }, [applyCatalog]);

  useLayoutEffect(() => {
    lifetime.current = {};
    void reload();
    return () => {
      lifetime.current = null;
      catalogRequest.current?.abort();
      catalogRequest.current = null;
      historyRequest.current?.abort();
      historyRequest.current = null;
    };
  }, [reload]);

  const loadHistoryPage = async (key: string, cursor: string | null, previousCursors: readonly (string | null)[], preserveError = false) => {
    if (lifetime.current === null) return;
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    setBusyKey(key);
    if (!preserveError) setError(null);
    try {
      const page = await userControlClient.configurationHistory(key, { cursor, limit: CONFIGURATION_HISTORY_PAGE_SIZE }, controller.signal);
      if (historyRequest.current !== controller || historyKeyRef.current !== key || controller.signal.aborted) return;
      setHistoryPage({ key, revisions: page.revisions, cursor, nextCursor: page.nextCursor, previousCursors });
    } catch (failure) {
      if (historyRequest.current === controller && !controller.signal.aborted && !preserveError) setError(() => failure);
    } finally {
      if (historyRequest.current === controller) {
        historyRequest.current = null;
        setBusyKey((current) => (current === key ? null : current));
      }
    }
  };

  const refreshHistory = async (key: string, preserveError = false) => {
    await loadHistoryPage(key, null, [], preserveError);
  };

  const navigateHistory = async (key: string, cursor: string | null, previousCursors: readonly (string | null)[]) => {
    await loadHistoryPage(key, cursor, previousCursors);
  };

  const save = async (entry: ConfigurationEntryView) => {
    const owner = lifetime.current;
    if (owner === null) return;
    catalogRequest.current?.abort();
    catalogRequest.current = null;
    setCatalogLoading(false);
    const raw = (drafts[entry.key] ?? '').trim();
    setBusyKey(entry.key);
    setError(null);
    setConflictKey(null);
    try {
      const next =
        raw === ''
          ? await userControlClient.resetConfiguration(entry.key, entry.revision)
          : await userControlClient.changeConfiguration([
              {
                key: entry.key,
                value: Number(raw),
                expectedRevision: entry.revision,
              },
            ]);
      if (lifetime.current !== owner) return;
      applyCatalog(next);
      setError(null);
      if (historyKeyRef.current === entry.key) await refreshHistory(entry.key);
    } catch (failure) {
      if (lifetime.current !== owner) return;
      setError(() => failure);
      if (failure instanceof ApiCommandError && failure.code === 'CONFIGURATION_REVISION_CONFLICT') {
        setConflictKey(entry.key);
      }
      if (historyKeyRef.current === entry.key) await refreshHistory(entry.key, true);
    } finally {
      if (lifetime.current === owner) setBusyKey((current) => (current === entry.key ? null : current));
    }
  };

  const reset = async (entry: ConfigurationEntryView) => {
    const owner = lifetime.current;
    if (owner === null) return;
    catalogRequest.current?.abort();
    catalogRequest.current = null;
    setCatalogLoading(false);
    setBusyKey(entry.key);
    setError(null);
    setConflictKey(null);
    try {
      const next = await userControlClient.resetConfiguration(entry.key, entry.revision);
      if (lifetime.current !== owner) return;
      applyCatalog(next);
      setError(null);
      if (historyKeyRef.current === entry.key) await refreshHistory(entry.key);
    } catch (failure) {
      if (lifetime.current !== owner) return;
      setError(() => failure);
      if (failure instanceof ApiCommandError && failure.code === 'CONFIGURATION_REVISION_CONFLICT') {
        setConflictKey(entry.key);
      }
      if (historyKeyRef.current === entry.key) await refreshHistory(entry.key, true);
    } finally {
      if (lifetime.current === owner) setBusyKey((current) => (current === entry.key ? null : current));
    }
  };

  const toggleHistory = async (key: string) => {
    if (historyKeyRef.current === key) {
      historyRequest.current?.abort();
      historyRequest.current = null;
      historyKeyRef.current = null;
      setHistoryKey(null);
      setHistoryPage(null);
      setBusyKey((current) => (current === key ? null : current));
      return;
    }
    historyKeyRef.current = key;
    setHistoryKey(key);
    await refreshHistory(key);
  };

  return (
    <section className={styles.catalogCard} aria-labelledby="configuration-catalog-heading">
      <div>
        <p className={styles.catalogEyebrow}>F1 CONFIGURATION CATALOG</p>
        <h2 id="configuration-catalog-heading">{locale === 'zh' ? '运行参数与变更历史' : 'Runtime parameters & change history'}</h2>
        <p>
          {locale === 'zh'
            ? `全部 ${entries?.length ?? '—'} 项配置由真实 owner 提供 saved、effective、默认值、边界、应用时机与 CAS 历史。`
            : `All ${entries?.length ?? '—'} owner-backed settings expose saved/effective/default values, bounds, apply timing, and CAS history.`}
        </p>
      </div>
      {entries === null && error === null ? <p>{t('loading', locale)}</p> : null}
      {entries === null
        ? null
        : GROUPS.map((group) => (
            <section key={group} className={styles.catalogGroup} aria-labelledby={`configuration-${group}`}>
              <h3 id={`configuration-${group}`}>{GROUP_LABELS[group][locale]}</h3>
              <div className={styles.catalogGrid}>
                {entries
                  .filter((entry) => CONFIGURATION_PRESENTATIONS[entry.key as F1ConfigurationKey].group === group)
                  .map((entry) => {
                    const presentation = CONFIGURATION_PRESENTATIONS[entry.key as F1ConfigurationKey];
                    const activeHistory = historyPage?.key === entry.key ? historyPage : null;
                    const revisions = activeHistory?.revisions ?? [];
                    return (
                      <article key={entry.key} className={styles.catalogItem} data-configuration-key={entry.key}>
                        <label>
                          <span>
                            {presentation.label[locale]} ({entry.unit})
                          </span>
                          <small>{presentation.description[locale]}</small>
                          <input
                            aria-label={presentation.label[locale]}
                            type="number"
                            min={entry.hardMinimum}
                            max={entry.hardMaximum}
                            step={1}
                            placeholder={`${entry.defaultMode === 'AUTO' ? 'Auto' : 'Default'} · ${entry.effectiveValue ?? '—'}`}
                            value={drafts[entry.key] ?? ''}
                            onChange={(event) =>
                              setDrafts((current) => ({
                                ...current,
                                [entry.key]: event.target.value,
                              }))
                            }
                          />
                        </label>
                        <dl className={styles.catalogFacts}>
                          <dt>Saved</dt>
                          <dd>{valueText(entry.savedValue, locale)}</dd>
                          <dt>Effective</dt>
                          <dd>{valueText(entry.effectiveValue, locale)}</dd>
                          {entry.key === 'cognition.interpretation.max_rounds' && cognitionRetry !== null ? (
                            <>
                              <dt>{locale === 'zh' ? '实际解释轮数上限' : 'Actual retry limit'}</dt>
                              <dd>
                                {cognitionRetry.effectiveMaxRounds} ·{' '}
                                {cognitionRetry.source === 'APPROVED_POLICY'
                                  ? locale === 'zh'
                                    ? '经批准的策略'
                                    : 'Approved policy'
                                  : locale === 'zh'
                                    ? '用户设置'
                                    : 'User setting'}
                              </dd>
                            </>
                          ) : null}
                          <dt>Default</dt>
                          <dd>{entry.defaultMode === 'AUTO' ? 'Auto' : entry.defaultValue}</dd>
                          <dt>Range</dt>
                          <dd>
                            {entry.hardMinimum}–{entry.hardMaximum} {entry.unit}
                          </dd>
                          <dt>Owner</dt>
                          <dd>{entry.owner}</dd>
                          <dt>Apply</dt>
                          <dd>{entry.applyMode}</dd>
                          <dt>Revision</dt>
                          <dd>{entry.revision}</dd>
                        </dl>
                        <div className={styles.catalogActions}>
                          <button type="button" disabled={catalogLoading || busyKey === entry.key} onClick={() => void save(entry)}>
                            {t('settingsConfigSave', locale)}
                          </button>
                          <button type="button" disabled={catalogLoading || busyKey === entry.key} onClick={() => void reset(entry)}>
                            {t('settingsConfigReset', locale)}
                          </button>
                          <button type="button" disabled={catalogLoading || busyKey === entry.key} onClick={() => void toggleHistory(entry.key)}>
                            {historyKey === entry.key ? (locale === 'zh' ? '收起历史' : 'Hide history') : locale === 'zh' ? '查看历史' : 'Show history'}
                          </button>
                        </div>
                        {historyKey === entry.key ? (
                          <div>
                            <ol className={styles.configurationHistory} aria-label={`${presentation.label[locale]} history`}>
                              {revisions.length === 0 ? <li>{locale === 'zh' ? '尚无变更' : 'No changes yet'}</li> : null}
                              {revisions.map((revision) => (
                                <li key={revision.revisionId} data-configuration-revision-id={revision.revisionId}>
                                  <strong>
                                    {revision.result === 'applied' ? (locale === 'zh' ? '已接受' : 'Accepted') : locale === 'zh' ? '已拒绝' : 'Rejected'}
                                  </strong>
                                  {' · '}
                                  {valueText(revision.previousValue, locale)} → {valueText(revision.value, locale)}
                                  {' · '}
                                  {revision.reasonCode}
                                  {' · '}
                                  {new Date(revision.createdAtMs).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}
                                </li>
                              ))}
                            </ol>
                            <nav aria-label={locale === 'zh' ? '配置历史分页' : 'Configuration history pages'}>
                              <button
                                type="button"
                                data-testid={`configuration-history-previous-${entry.key}`}
                                disabled={busyKey === entry.key || activeHistory === null || activeHistory.previousCursors.length === 0}
                                onClick={() => {
                                  if (activeHistory === null || activeHistory.previousCursors.length === 0) return;
                                  const cursor = activeHistory.previousCursors.at(-1) ?? null;
                                  void navigateHistory(entry.key, cursor, activeHistory.previousCursors.slice(0, -1));
                                }}
                              >
                                {locale === 'zh' ? '较新' : 'Newer'}
                              </button>
                              <button
                                type="button"
                                data-testid={`configuration-history-next-${entry.key}`}
                                disabled={busyKey === entry.key || activeHistory?.nextCursor == null}
                                onClick={() => {
                                  if (activeHistory?.nextCursor == null) return;
                                  void navigateHistory(entry.key, activeHistory.nextCursor, [...activeHistory.previousCursors, activeHistory.cursor]);
                                }}
                              >
                                {locale === 'zh' ? '较早' : 'Older'}
                              </button>
                            </nav>
                          </div>
                        ) : null}
                      </article>
                    );
                  })}
              </div>
            </section>
          ))}
      {error === null ? null : (
        <p role="alert" data-testid="configuration-catalog-error">
          {commandErrorText(error, locale)}
          {conflictKey === null ? null : (
            <>
              {' '}
              <button type="button" disabled={catalogLoading || busyKey !== null} onClick={() => void reload()}>
                {t('settingsConfigReload', locale)}
              </button>
            </>
          )}
        </p>
      )}
    </section>
  );
}
