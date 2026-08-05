import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { translate as t } from '../i18n';
import { useUiPreferences } from '../preferences/UiPreferencesProvider';
import { useSession } from '../session/SessionProvider';
import { selectProject } from '../features/projects/api';
import {
  CONTROL_CENTER_ROUTES,
  NAVIGATION_GROUP_LABELS,
  routeForPath,
  type NavigationGroup,
} from './route-registry';
import styles from './app-shell.module.css';

const GROUP_ORDER: readonly NavigationGroup[] = ['today', 'run', 'system'];

export function AppShell() {
  const location = useLocation();
  const { session, replaceProjectCommand } = useSession();
  const { resolvedTheme, setThemePreference } = useUiPreferences();
  const [projectBusy, setProjectBusy] = useState(false);
  const [projectFailed, setProjectFailed] = useState(false);
  const locale = session?.userControl.locale ?? 'en';
  const currentRoute = routeForPath(location.pathname);

  useEffect(() => {
    const title = currentRoute?.title[locale] ?? t('notFoundTitle', locale);
    document.title = `${title} · Sapilume`;
  }, [currentRoute, locale]);

  if (session === null) {
    return null;
  }

  const chooseProject = async (projectId: string) => {
    setProjectBusy(true);
    setProjectFailed(false);
    try {
      replaceProjectCommand(await selectProject(projectId));
    } catch {
      setProjectFailed(true);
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
        <NavLink className={styles.brand ?? ''} to="/" aria-label={t('appName', locale)}>
          <span className={styles.brandMark} aria-hidden="true">S</span>
          <span>
            <strong>Sapilume</strong>
            <small>{t('appTagline', locale)}</small>
          </span>
        </NavLink>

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
          {projectFailed ? <span role="alert">{t('commandFailed', locale)}</span> : null}
        </label>

        <nav className={styles.navigation} aria-label={t('appName', locale)}>
          {GROUP_ORDER.map((group) => (
            <div className={styles.navigationGroup} key={group}>
              <p>{NAVIGATION_GROUP_LABELS[group][locale]}</p>
              {CONTROL_CENTER_ROUTES.filter((route) => route.group === group).map((route) => (
                <NavLink
                  key={route.id}
                  to={route.path}
                  end={route.path === '/'}
                  className={({ isActive }) => (isActive ? styles.activeNav : styles.navItem)}
                >
                  <span className={styles.navGlyph} aria-hidden="true" data-route={route.id} />
                  <span>{route.label[locale]}</span>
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
            <p>{currentRoute?.label[locale] ?? t('notFoundTitle', locale)}</p>
            <strong>{currentRoute?.title[locale] ?? t('notFoundTitle', locale)}</strong>
          </div>
          <div className={styles.topActions}>
            {session.needsAttention.length > 0 ? (
              <NavLink to="/system">
                {t('needsAttentionTitle', locale)} · {session.needsAttention.length}
              </NavLink>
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
