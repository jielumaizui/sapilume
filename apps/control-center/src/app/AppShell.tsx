import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { translate as t } from '../i18n';
import { userControlClient } from '../api/user-control-client';
import { commandErrorText } from '../api/command-error';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import { useSession } from '../session/SessionProvider';
import {
  CONTROL_CENTER_ROUTES,
  NAVIGATION_GROUP_LABEL_KEYS,
  routeForPath,
  type NavigationGroup,
} from './route-registry';
import { pathForRoute } from './route-paths';
import styles from './app-shell.module.css';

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

export function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const { session, replaceProjectCommand, replaceUserControl } = useSession();
  const { resolvedTheme, setThemePreference } = useUiPreferences();
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<unknown | null>(null);
  const [localeBusy, setLocaleBusy] = useState(false);
  const [localeError, setLocaleError] = useState<unknown | null>(null);
  const [query, setQuery] = useState('');
  const locale = session?.userControl.locale ?? 'en';
  const currentRoute = routeForPath(location.pathname);

  useEffect(() => {
    const title =
      currentRoute === undefined ? t('notFoundTitle', locale) : t(currentRoute.titleKey, locale);
    document.title = `${title} · Sapilume`;
  }, [currentRoute, locale]);

  useEffect(() => {
    document.documentElement.dataset['locale'] = locale;
    const focusSearch = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        event.key === '/' &&
        !(target instanceof HTMLInputElement) &&
        !(target instanceof HTMLTextAreaElement) &&
        !(target instanceof HTMLSelectElement)
      ) {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [locale]);

  const searchResults = useMemo(() => {
    const languageTag = locale === 'zh' ? 'zh-CN' : 'en-US';
    const normalized = query.trim().toLocaleLowerCase(languageTag);
    if (normalized === '') return [];
    return CONTROL_CENTER_ROUTES.filter((route) =>
      `${t(route.labelKey, locale)} ${t(route.titleKey, locale)}`
        .toLocaleLowerCase(languageTag)
        .includes(normalized),
    ).slice(0, 5);
  }, [locale, query]);

  if (session === null) return null;

  const chooseProject = async (projectId: string) => {
    setProjectBusy(true);
    setProjectError(null);
    try {
      replaceProjectCommand(await userControlClient.selectProject(projectId));
    } catch (error) {
      setProjectError(() => error);
    } finally {
      setProjectBusy(false);
    }
  };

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
    const first = searchResults[0];
    if (first === undefined) return;
    void navigate(first.path);
    setQuery('');
  };

  return (
    <div className={styles.shell}>
      <a className={styles.skipLink} href="#main-content">{t('skipToContent', locale)}</a>
      <aside className={styles.sidebar} aria-label={t('appName', locale)}>
        <Link className={styles.brand} to={pathForRoute('garden')} aria-label={t('appName', locale)}>
          <span className={styles.brandFlower} aria-hidden="true"><i /><i /><i /><i /><i /></span>
          <span>
            <strong>Sapilume</strong>
            <small>LUMEN GARDEN ·<br />COGNITION SPACES</small>
          </span>
        </Link>

        <label className={styles.projectPicker}>
          <span>{t('sidebarProjectLabel', locale)}</span>
          <select
            value={session.userControl.defaultProjectId ?? ''}
            disabled={projectBusy || session.projects.length === 0}
            onChange={(event) => {
              if (event.target.value !== '') void chooseProject(event.target.value);
            }}
          >
            <option value="">{t('sidebarNoProject', locale)}</option>
            {session.projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>{project.name}</option>
            ))}
          </select>
          {projectError === null ? null : (
            <span role="alert">{commandErrorText(projectError, locale)}</span>
          )}
        </label>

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
                  <span className={styles.navIndex} aria-hidden="true">{ROUTE_INDEX[route.id]}</span>
                  <span>{t(route.labelKey, locale)}</span>
                </NavLink>
                ))}
            </div>
          ))}
        </nav>

        <div className={styles.localStatus}>
          <strong><span className={styles.statusDot} aria-hidden="true" />{t('localCoreLabel', locale)} · {t('localCoreConnected', locale)}</strong>
          <small>
            {locale === 'zh'
              ? '真实数据与操作均受 Project、权限和生命周期边界约束。'
              : 'Real data and actions remain bounded by project, permission, and lifecycle.'}
          </small>
          <Link to={pathForRoute('settings')}>
            {locale === 'zh' ? '查看视觉与动效设置' : 'View visual & motion settings'}
          </Link>
        </div>
      </aside>

      <div className={styles.workspace}>
        <header className={styles.topbar}>
          <strong className={styles.breadcrumb}>
            {currentRoute === undefined ? t('notFoundTitle', locale) : t(currentRoute.labelKey, locale)}
          </strong>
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
                aria-label={locale === 'zh' ? '全局导航搜索' : 'Global navigation search'}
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
                <div className={styles.searchResults} role="listbox">
                  {searchResults.length === 0 ? (
                    <p>{locale === 'zh' ? '没有匹配的页面' : 'No matching page'}</p>
                  ) : searchResults.map((route) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected="false"
                      key={route.id}
                      onClick={() => {
                        void navigate(route.path);
                        setQuery('');
                      }}
                    >
                      <span>{ROUTE_INDEX[route.id]}</span>
                      <strong>{t(route.labelKey, locale)}</strong>
                    </button>
                  ))}
                </div>
              )}
            </form>
            {session.needsAttention.length > 0 ? (
              <Link className={styles.attentionLink} to={pathForRoute('system')}>
                {t('needsAttentionTitle', locale)} · {session.needsAttention.length}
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
          <p className={styles.topError} role="alert">{commandErrorText(localeError, locale)}</p>
        )}
        <main id="main-content" className={styles.main} tabIndex={-1}><Outlet /></main>
      </div>
    </div>
  );
}
