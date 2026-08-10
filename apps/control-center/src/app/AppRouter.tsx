import {
  Component,
  Suspense,
  lazy,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { Route, Routes, useLocation } from 'react-router';
import { translate as t } from '../i18n';
import { NotFoundPage } from '../pages/NotFoundPage';
import type { PageEntryProps } from '../pages/page-entry';
import { useSession } from '../session/SessionProvider';
import { AppShell } from './AppShell';
import {
  CONTROL_CENTER_ROUTES,
  type ControlCenterRoute,
} from './route-registry';
import { pathForRoute } from './route-paths';
import primitives from '../components/primitives.module.css';
import styles from './app-router.module.css';

const LAZY_ROUTES = CONTROL_CENTER_ROUTES.map((route) => ({
  route,
  Component: lazy(route.load),
}));

class RouteErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Rendering is intentionally contained; the visible fallback owns recovery.
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function PageLoadFailure() {
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  return (
    <section className={primitives.surfaceCard} role="alert">
      <h1>{t('routeFailed', locale)}</h1>
      <button type="button" onClick={() => window.location.reload()}>
        {t('routeRetry', locale)}
      </button>
    </section>
  );
}

function LazyPage({ children }: { children: ReactNode }) {
  const location = useLocation();
  const { session } = useSession();
  const locale = session?.userControl.locale ?? 'en';
  return (
    <RouteErrorBoundary key={location.pathname} fallback={<PageLoadFailure />}>
      <Suspense fallback={<p className={styles.pageLoading}>{t('routeLoading', locale)}</p>}>
        {children}
      </Suspense>
    </RouteErrorBoundary>
  );
}

function RegisteredPage({
  Component,
  route,
}: {
  Component: ComponentType<PageEntryProps>;
  route: ControlCenterRoute;
}) {
  const { session } = useSession();
  if (session === null) return null;
  const locale = session.userControl.locale ?? 'en';
  return (
    <LazyPage>
      <Component
        eyebrow={route.eyebrow}
        title={t(route.titleKey, locale)}
        displayTitle={t(route.narrativeTitleKey, locale)}
        gardenPath={pathForRoute('garden')}
        dataPrivacyPath={pathForRoute('dataPrivacy')}
      />
    </LazyPage>
  );
}

export function AppRouter() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        {LAZY_ROUTES.map(({ route, Component }) =>
          route.path === '/' ? (
            <Route
              key={route.id}
              index
              element={<RegisteredPage Component={Component} route={route} />}
            />
          ) : (
            <Route
              key={route.id}
              path={route.path}
              caseSensitive
              element={<RegisteredPage Component={Component} route={route} />}
            />
          ),
        )}
        <Route path="*" element={<NotFoundPage gardenPath={pathForRoute('garden')} />} />
      </Route>
    </Routes>
  );
}
