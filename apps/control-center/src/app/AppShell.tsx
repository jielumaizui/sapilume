import type { GlobalSearchResponse } from '@sapilume/core/control-center/discovery-contract';
import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { commandErrorText } from '../api/command-error';
import { userControlClient } from '../api/user-control-client';
import { hasOpenDialog } from '../components/Dialog';
import { translate as t } from '../i18n';
import { type InspectorDescriptor, parseInspectorDescriptor, writeInspectorDescriptor } from '../inspector/inspector-model';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import { useSession } from '../session/SessionProvider';
import { sessionCacheRevision } from '../session/session-state';
import styles from './app-shell.module.css';
import { EvidenceAnswerResults } from './EvidenceAnswerResults';
import { retrievalDegradationMessage } from './retrieval-degradation';
import { pathForRoute } from './route-paths';
import { CONTROL_CENTER_ROUTES, NAVIGATION_GROUP_LABEL_KEYS, type NavigationGroup, routeForPath } from './route-registry';

const GROUP_ORDER: readonly NavigationGroup[] = ['today', 'cognition', 'run', 'system'];

const ROUTE_INDEX: Readonly<Record<(typeof CONTROL_CENTER_ROUTES)[number]['id'], string>> = {
  garden: '01',
  sources: '02',
  workshop: '03',
  hive: '04',
  agents: '05',
  dataPrivacy: '06',
  system: '07',
  settings: '08',
};

const SEARCH_GROUPS = [
  { key: 'cognitions', index: 'COG', label: { zh: '认知', en: 'Cognition' } },
  { key: 'sources', index: 'SRC', label: { zh: '来源', en: 'Sources' } },
  { key: 'workshopArtifacts', index: 'WIP', label: { zh: '形成过程', en: 'Formation' } },
] as const;

type SearchSelection = {
  readonly group: (typeof SEARCH_GROUPS)[number]['key'];
  readonly result: GlobalSearchResponse['groups'][(typeof SEARCH_GROUPS)[number]['key']][number];
};

function firstSearchResult(response: GlobalSearchResponse | null): SearchSelection | undefined {
  if (response === null) return undefined;
  for (const group of SEARCH_GROUPS) {
    const result = response.groups[group.key][0];
    if (result !== undefined) return { group: group.key, result };
  }
  return undefined;
}

function searchResultPath(selection: SearchSelection): string {
  const target =
    selection.group === 'cognitions'
      ? {
          route: 'hive' as const,
          descriptor: { kind: 'cognition', id: selection.result.id } satisfies InspectorDescriptor,
        }
      : selection.group === 'sources'
        ? {
            route: 'sources' as const,
            descriptor: { kind: 'source', id: selection.result.id } satisfies InspectorDescriptor,
          }
        : {
            route: 'workshop' as const,
            descriptor: {
              kind: 'cognition-operation',
              id: 'operationId' in selection.result ? selection.result.operationId : selection.result.id,
            } satisfies InspectorDescriptor,
          };
  const parameters = writeInspectorDescriptor(new URLSearchParams(), target.descriptor);
  return `${pathForRoute(target.route)}?${parameters.toString()}`;
}

function searchProjectionState(response: GlobalSearchResponse | null) {
  if (response === null) return null;
  const states = [response.projections.cognitions, response.projections.sources.readiness, response.projections.workshop.readiness];
  if (states.includes('FAILED')) return 'FAILED';
  if (states.includes('DEGRADED')) return 'DEGRADED';
  if (states.includes('UPDATING')) return 'UPDATING';
  return 'CURRENT';
}

export function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const { session, replaceUserControl } = useSession();
  const { resolvedTheme, setThemePreference } = useUiPreferences();
  const [localeBusy, setLocaleBusy] = useState(false);
  const [localeError, setLocaleError] = useState<unknown | null>(null);
  const [query, setQuery] = useState('');
  const [searchSnapshot, setSearchResponse] = useState<{ revision: string; value: GlobalSearchResponse } | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchFailure, setSearchError] = useState<{ revision: string; value: unknown } | null>(null);
  const searchRevision = JSON.stringify([query.trim(), ...(['sources', 'workshop', 'hive'] as const).map((space) => sessionCacheRevision(session, space))]);
  const searchResponse = searchSnapshot?.revision === searchRevision ? searchSnapshot.value : null;
  const searchError = searchFailure?.revision === searchRevision ? searchFailure.value : null;
  const locale = session?.userControl.locale ?? 'en';
  const currentRoute = routeForPath(location.pathname);
  const inspectorOpen = parseInspectorDescriptor(new URLSearchParams(location.search)) !== null;

  useEffect(() => {
    const title = currentRoute === undefined ? t('notFoundTitle', locale) : t(currentRoute.titleKey, locale);
    document.title = `${title} · Sapilume`;
  }, [currentRoute, locale]);

  useEffect(() => {
    document.documentElement.dataset['locale'] = locale;
    const focusSearch = (event: KeyboardEvent) => {
      const target = event.target;
      if (inspectorOpen || hasOpenDialog(document)) return;
      if (event.key === '/' && !(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement) && !(target instanceof HTMLSelectElement)) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [inspectorOpen, locale]);

  useEffect(() => {
    const normalized = query.trim();
    if (normalized === '') {
      setSearchResponse(null);
      setSearchError(null);
      setSearchBusy(false);
      return;
    }
    const controller = new AbortController();
    setSearchResponse(null);
    setSearchError(null);
    const timeout = globalThis.setTimeout(() => {
      setSearchBusy(true);
      void import('../api/discovery-client')
        .then(({ discoveryClient }) => discoveryClient.search(normalized, controller.signal))
        .then(
          (response) => !controller.signal.aborted && setSearchResponse({ revision: searchRevision, value: response }),
          (failure) => !controller.signal.aborted && setSearchError({ revision: searchRevision, value: failure }),
        )
        .finally(() => !controller.signal.aborted && setSearchBusy(false));
    }, 180);
    return () => {
      globalThis.clearTimeout(timeout);
      controller.abort();
    };
  }, [query, searchRevision]);

  if (session === null) return null;

  const toggleLocale = async () => {
    setLocaleBusy(true);
    setLocaleError(null);
    try {
      replaceUserControl(await userControlClient.chooseLocale(locale === 'zh' ? 'en' : 'zh'));
    } catch (error) {
      setLocaleError(() => error);
    } finally {
      setLocaleBusy(false);
    }
  };

  const submitSearch = () => {
    const first = firstSearchResult(searchResponse);
    if (first === undefined) return;
    void navigate(searchResultPath(first));
    setQuery('');
  };
  const projectionState = searchProjectionState(searchResponse);
  const projectionMessage =
    projectionState === 'FAILED'
      ? t('searchProjectionFailed', locale)
      : projectionState === 'DEGRADED'
        ? t('searchProjectionDegraded', locale)
        : projectionState === 'UPDATING'
          ? t('searchProjectionUpdating', locale)
          : null;
  const retrievalMessage =
    searchResponse?.cognitionRetrieval.state === 'INDEX_STALE'
      ? locale === 'zh'
        ? '认知索引正在更新；当前仍显示来源与形成过程结果。'
        : 'The cognition index is updating; Sources and Formation results remain available.'
      : searchResponse?.cognitionRetrieval.state === 'UNAVAILABLE'
        ? locale === 'zh'
          ? '认知检索暂时不可用；当前仍显示来源与形成过程结果。'
          : 'Cognition retrieval is temporarily unavailable; Sources and Formation results remain available.'
        : retrievalDegradationMessage(searchResponse?.cognitionRetrieval.trace ?? null, locale);

  return (
    <div className={styles.shell} data-app-shell inert={inspectorOpen}>
      <a className={styles.skipLink} href="#main-content">
        {t('skipToContent', locale)}
      </a>
      <aside className={styles.sidebar} aria-label={t('appName', locale)}>
        <Link className={styles.brand} to={pathForRoute('garden')} aria-label={t('appName', locale)}>
          <span className={styles.brandFlower} aria-hidden="true">
            <i />
            <i />
            <i />
            <i />
            <i />
          </span>
          <span>
            <strong>Sapilume</strong>
            <small>
              LUMEN GARDEN ·<br />
              COGNITION SPACES
            </small>
          </span>
        </Link>

        <div className={styles.spaceLabel}>
          <span>{locale === 'zh' ? '认知空间' : 'Cognition space'}</span>
          <strong>{locale === 'zh' ? '全局' : 'Global'}</strong>
        </div>

        <nav className={styles.navigation} aria-label={t('appName', locale)}>
          {GROUP_ORDER.map((group) => (
            <div className={styles.navigationGroup} key={group}>
              <p>{t(NAVIGATION_GROUP_LABEL_KEYS[group], locale)}</p>
              {CONTROL_CENTER_ROUTES.filter((route) => route.group === group)
                .sort((left, right) => ROUTE_INDEX[left.id].localeCompare(ROUTE_INDEX[right.id]))
                .map((route) => (
                  <NavLink
                    key={route.id}
                    to={route.path}
                    end
                    caseSensitive
                    aria-label={t(route.titleKey, locale)}
                    className={({ isActive }) => (isActive ? styles.activeNav : styles.navItem)}
                  >
                    <span className={styles.navIndex} aria-hidden="true">
                      {ROUTE_INDEX[route.id]}
                    </span>
                    <span>{t(route.labelKey, locale)}</span>
                  </NavLink>
                ))}
            </div>
          ))}
        </nav>

        <div className={styles.localStatus}>
          <strong>
            <span className={styles.statusDot} aria-hidden="true" />
            {t('localCoreLabel', locale)} · {t('localCoreConnected', locale)}
          </strong>
          <small>{locale === 'zh' ? '真实数据与操作均受权限和生命周期边界约束。' : 'Real data and actions remain bounded by permission and lifecycle.'}</small>
          <Link to={pathForRoute('settings')}>{locale === 'zh' ? '查看视觉与动效设置' : 'View visual & motion settings'}</Link>
        </div>
      </aside>

      <div className={styles.workspace}>
        <header className={styles.topbar}>
          <strong className={styles.breadcrumb}>{currentRoute === undefined ? t('notFoundTitle', locale) : t(currentRoute.labelKey, locale)}</strong>
          <div className={styles.topActions}>
            <form
              className={styles.search}
              role="search"
              onSubmit={(event) => {
                event.preventDefault();
                submitSearch();
              }}
            >
              <input
                ref={searchRef}
                type="search"
                value={query}
                aria-label={locale === 'zh' ? '全局搜索' : 'Global search'}
                placeholder={locale === 'zh' ? '搜索聊天、处理过程、认知…' : 'Search chats, formation, cognition…'}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    setQuery('');
                    event.currentTarget.blur();
                  }
                }}
              />
              <kbd>/</kbd>
              {query.trim() === '' ? null : (
                <div className={styles.searchResults} role="region" aria-label={t('searchResultsLabel', locale)}>
                  {searchBusy ? <p>{locale === 'zh' ? '正在搜索…' : 'Searching…'}</p> : null}
                  {searchError === null ? null : <p role="alert">{commandErrorText(searchError, locale)}</p>}
                  {projectionMessage === null ? null : <p role={projectionState === 'FAILED' ? 'alert' : 'status'}>{projectionMessage}</p>}
                  {retrievalMessage === null ? null : <p role="status">{retrievalMessage}</p>}
                  {searchResponse === null ? null : (
                    <EvidenceAnswerResults
                      response={searchResponse}
                      locale={locale}
                      onOpenEvidence={(target) => {
                        const parameters = writeInspectorDescriptor(new URLSearchParams(), {
                          kind: 'source',
                          id: target.sourceId,
                          evidenceSpanId: target.evidenceSpanId,
                        });
                        void navigate(`${pathForRoute('sources')}?${parameters.toString()}`);
                        setQuery('');
                      }}
                    />
                  )}
                  {!searchBusy && searchError === null && searchResponse !== null && firstSearchResult(searchResponse) === undefined ? (
                    <p>{locale === 'zh' ? '没有匹配的认知、来源或过程产物' : 'No matching cognition, source, or formation artifact'}</p>
                  ) : null}
                  {searchResponse === null
                    ? null
                    : SEARCH_GROUPS.map((group) => {
                        const results = searchResponse.groups[group.key];
                        if (results.length === 0) return null;
                        return (
                          <section key={group.key} aria-label={group.label[locale]}>
                            <p>{group.label[locale]}</p>
                            {results.map((result) => (
                              <button
                                type="button"
                                key={`${group.key}:${result.id}`}
                                onClick={() => {
                                  void navigate(searchResultPath({ group: group.key, result }));
                                  setQuery('');
                                }}
                              >
                                <span>{group.index}</span>
                                <strong>{result.title}</strong>
                                <small>
                                  {result.detail}
                                  {'evidenceSpans' in result
                                    ? ` · ${t('searchExactEvidenceCount', locale).replace('{count}', String(result.evidenceSpans.length))}`
                                    : ''}
                                </small>
                              </button>
                            ))}
                          </section>
                        );
                      })}
                </div>
              )}
            </form>
            {session.needsAttention.totalCount > 0 ? (
              <Link className={styles.attentionLink} to={pathForRoute('system')}>
                {t('needsAttentionTitle', locale)} · {session.needsAttention.totalCount}
              </Link>
            ) : null}
            <button
              type="button"
              className={styles.themeButton}
              aria-label={t('settingsThemeLabel', locale)}
              onClick={() => setThemePreference(resolvedTheme === 'dawn' ? 'moon' : 'dawn')}
            >
              <span aria-hidden="true">{resolvedTheme === 'dawn' ? '☾' : '☀'}</span>
              {resolvedTheme === 'dawn' ? t('settingsThemeMoon', locale) : t('settingsThemeDawn', locale)}
            </button>
            <button
              type="button"
              className={styles.languageButton}
              disabled={localeBusy}
              aria-label={t('languageLabel', locale)}
              onClick={() => void toggleLocale()}
            >
              {locale === 'zh' ? 'EN' : '中'}
            </button>
            <span className={styles.liveBadge}>LOCAL · LIVE</span>
          </div>
        </header>
        {localeError === null ? null : (
          <p className={styles.topError} role="alert">
            {commandErrorText(localeError, locale)}
          </p>
        )}
        <main id="main-content" className={styles.main} tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
