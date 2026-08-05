import { Component, Suspense, lazy, type ErrorInfo, type ReactNode } from 'react';
import { Route, Routes, useLocation } from 'react-router';
import { translate as t } from '../i18n';
import { useSession } from '../session/SessionProvider';
import { AppShell } from './AppShell';
import { NotFoundPage } from './NotFoundPage';
import { CONTROL_CENTER_ROUTES } from './route-registry';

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
    <section className="surface-card" role="alert">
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
      <Suspense fallback={<p className="page-loading">{t('routeLoading', locale)}</p>}>
        {children}
      </Suspense>
    </RouteErrorBoundary>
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
              element={
                <LazyPage>
                  <Component />
                </LazyPage>
              }
            />
          ) : (
            <Route
              key={route.id}
              path={route.path}
              element={
                <LazyPage>
                  <Component />
                </LazyPage>
              }
            />
          ),
        )}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
