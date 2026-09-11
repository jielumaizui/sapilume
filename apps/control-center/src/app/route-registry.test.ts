import { describe, expect, it } from 'vitest';
import { STRINGS } from '../i18n';
import { CONTROL_CENTER_ROUTES, routeForPath } from './route-registry';
import { pathForRoute } from './route-paths';

describe('Control Center route registry', () => {
  it('owns the exact F1 navigation surface, including the three real cognition spaces', () => {
    expect(CONTROL_CENTER_ROUTES.map(({ id, path, group }) => ({ id, path, group }))).toEqual([
      { id: 'sources', path: '/sources', group: 'cognition' },
      { id: 'workshop', path: '/workshop', group: 'cognition' },
      { id: 'hive', path: '/hive', group: 'cognition' },
      { id: 'garden', path: '/', group: 'today' },
      { id: 'agents', path: '/agents', group: 'run' },
      { id: 'dataPrivacy', path: '/data-privacy', group: 'system' },
      { id: 'settings', path: '/settings', group: 'system' },
      { id: 'system', path: '/system', group: 'system' },
    ]);
  });

  it('has unique paths and resolves all navigation metadata through i18n keys', () => {
    expect(new Set(CONTROL_CENTER_ROUTES.map((route) => route.path)).size).toBe(CONTROL_CENTER_ROUTES.length);
    for (const route of CONTROL_CENTER_ROUTES) {
      expect(STRINGS[route.labelKey].zh.length, `${route.id}.label.zh`).toBeGreaterThan(0);
      expect(STRINGS[route.labelKey].en.length, `${route.id}.label.en`).toBeGreaterThan(0);
      expect(STRINGS[route.titleKey].zh.length, `${route.id}.title.zh`).toBeGreaterThan(0);
      expect(STRINGS[route.titleKey].en.length, `${route.id}.title.en`).toBeGreaterThan(0);
      expect(route.load).toBeTypeOf('function');
    }
  });

  it('does not register future, unowned spaces', () => {
    expect(CONTROL_CENTER_ROUTES.map((route) => route.path)).not.toEqual(expect.arrayContaining(['/operations', '/improvements']));
  });

  it('uses the Router matching contract for Shell metadata too', () => {
    expect(routeForPath('/agents/')?.id).toBe('agents');
    expect(routeForPath('/agents/extra')).toBeUndefined();
    expect(routeForPath('/AGENTS')).toBeUndefined();
  });

  it('resolves internal navigation through the dependency-leaf path owner', () => {
    expect(CONTROL_CENTER_ROUTES.map(({ id }) => pathForRoute(id))).toEqual([
      '/sources',
      '/workshop',
      '/hive',
      '/',
      '/agents',
      '/data-privacy',
      '/settings',
      '/system',
    ]);
  });
});
