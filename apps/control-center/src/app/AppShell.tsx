import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { translate as t } from '../i18n';
import { controlCenterClient } from '../api/control-center-client';
import { commandErrorText } from '../api/command-error';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import { useSession } from '../session/SessionProvider';
import {
  CONTROL_CENTER_ROUTES,
  NAVIGATION_GROUP_LABEL_KEYS,
  pathForRoute,
  routeForPath,
  type NavigationGroup,
} from './route-registry';
import styles from './app-shell.module.css';

const GROUP_ORDER: readonly NavigationGroup[] = ['today', 'cognition', 'run', 'system'];

export function AppShell() {
  const location = useLocation();
  const { session, replaceProjectCommand } = useSession();
  const { resolvedTheme, setThemePreference } = useUiPreferences();
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectError, setProjectError] = useState<unknown | null>(null);
  const locale = session?.userControl.locale ?? 'en';
  const currentRoute = routeForPath(location.pathname);

  useEffect(() => {
    const title =
      currentRoute === undefined ? t('notFoundTitle', locale) : t(currentRoute.titleKey, locale);
    document.title = `${title} · Sapilume`;
  }, [currentRoute, locale]);

  if (session === null) {
    return null;
  }

  const chooseProject = async (projectId: string) => {
    setProjectBusy(true);
    setProjectError(null);
    try {
      replaceProjectCommand(await controlCenterClient.selectProject(projectId));
    } catch (error) {
      setProjectError(() => error);
    } finally {
      setProjectBusy(false);
    }
  };

  return (
    <div className={styles.shell}>
      <a className={styles.skipLink} href="#main-content">
        {t('skipToContent', locale)}
      </a>
      <aside className={styles.sidebar} aria-label={t('appName', locale)}>
        <Link
          className={styles.brand ?? ''}
          to={pathForRoute('garden')}
          aria-label={t('appName', locale)}
        >
          <span className={styles.brandMark} aria-hidden="true">S</span>
          <span>
            <strong>Sapilume</strong>
            <small>{t('appTagline', locale)}</small>
          </span>
        </Link>

        <label className={styles.projectPicker}>
          <span>{t('sidebarProjectLabel', locale)}</span>
          <select
            value={session.userControl.defaultProjectId ?? ''}
            disabled={projectBusy || session.projects.length === 0}
            onChange={(event) => {
              if (event.target.value !== '') {
                void chooseProject(event.target.value);
              }
            }}
          >
            <option value="">{t('sidebarNoProject', locale)}</option>
            {session.projects.map((project) => (
              <option key={project.projectId} value={project.projectId}>
                {project.name}
              </option>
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
              {CONTROL_CENTER_ROUTES.filter((route) => route.group === group).map((route) => (
                <NavLink
                  key={route.id}
                  to={route.path}
                  end
                  caseSensitive
                  className={({ isActive }) => (isActive ? styles.activeNav : styles.navItem)}
                >
                  <span className={styles.navGlyph} aria-hidden="true" data-route={route.id} />
                  <span>{t(route.labelKey, locale)}</span>
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className={styles.localStatus}>
          <span className={styles.statusDot} aria-hidden="true" />
          <span>
            <small>{t('localCoreLabel', locale)}</small>
            <strong>{t('localCoreConnected', locale)}</strong>
          </span>
        </div>
      </aside>

      <div className={styles.workspace}>
        <header className={styles.topbar}>
          <div>
            <p>
              {currentRoute === undefined
                ? t('notFoundTitle', locale)
                : t(currentRoute.labelKey, locale)}
            </p>
            <strong>
              {currentRoute === undefined
                ? t('notFoundTitle', locale)
                : t(currentRoute.titleKey, locale)}
            </strong>
          </div>
          <div className={styles.topActions}>
            {session.needsAttention.length > 0 ? (
              <Link to={pathForRoute('system')}>
                {t('needsAttentionTitle', locale)} · {session.needsAttention.length}
              </Link>
            ) : null}
            <button
              type="button"
              className={styles.themeButton}
              aria-label={t('settingsThemeLabel', locale)}
              onClick={() => setThemePreference(resolvedTheme === 'dawn' ? 'moon' : 'dawn')}
            >
              <span aria-hidden="true">{resolvedTheme === 'dawn' ? '☼' : '☾'}</span>
            </button>
          </div>
        </header>
        <main id="main-content" className={styles.main} tabIndex={-1}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
