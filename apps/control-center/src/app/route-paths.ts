export type RouteId = 'garden' | 'sources' | 'workshop' | 'hive' | 'agents' | 'improvements' | 'dataPrivacy' | 'settings' | 'system';

export type RoutePath = '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/improvements' | '/data-privacy' | '/settings' | '/system';

const ROUTE_PATHS: Readonly<Record<RouteId, RoutePath>> = {
  garden: '/',
  sources: '/sources',
  workshop: '/workshop',
  hive: '/hive',
  agents: '/agents',
  improvements: '/improvements',
  dataPrivacy: '/data-privacy',
  settings: '/settings',
  system: '/system',
};

export function pathForRoute(routeId: RouteId): RoutePath {
  return ROUTE_PATHS[routeId];
}
