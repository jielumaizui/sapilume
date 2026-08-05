import { describe, expect, it } from 'vitest';
import { STRINGS } from '../i18n';
import { CONTROL_CENTER_ROUTES, pathForRoute, routeForPath } from './route-registry';

describe('Control Center route registry', () => {
  it('owns the exact ordered F0 navigation surface', () => {
    expect(
      CONTROL_CENTER_ROUTES.map(({ id, path, group }) => ({ id, path, group })),
    ).toEqual([
      { id: 'garden', path: '/', group: 'today' },
      { id: 'agents', path: '/agents', group: 'run' },
      { id: 'dataPrivacy', path: '/data-privacy', group: 'system' },
      { id: 'settings', path: '/settings', group: 'system' },
      { id: 'system', path: '/system', group: 'system' },
    ]);
  });

  it('has unique paths and resolves all navigation metadata through i18n keys', () => {
    expect(new Set(CONTROL_CENTER_ROUTES.map((route) => route.path)).size).toBe(
      CONTROL_CENTER_ROUTES.length,
    );
    for (const route of CONTROL_CENTER_ROUTES) {
      expect(STRINGS[route.labelKey].zh.length, `${route.id}.label.zh`).toBeGreaterThan(0);
      expect(STRINGS[route.labelKey].en.length, `${route.id}.label.en`).toBeGreaterThan(0);
      expect(STRINGS[route.titleKey].zh.length, `${route.id}.title.zh`).toBeGreaterThan(0);
      expect(STRINGS[route.titleKey].en.length, `${route.id}.title.en`).toBeGreaterThan(0);
      expect(route.load).toBeTypeOf('function');
    }
  });

  it('does not register future cognition or operation pages before their owners exist', () => {
    expect(CONTROL_CENTER_ROUTES.map((route) => route.path)).not.toEqual(
      expect.arrayContaining(['/sources', '/workshop', '/hive', '/operations', '/improvements']),
    );
  });

  it('uses the Router matching contract for Shell metadata too', () => {
    expect(routeForPath('/agents/')?.id).toBe('agents');
    expect(routeForPath('/agents/extra')).toBeUndefined();
    expect(routeForPath('/AGENTS')).toBeUndefined();
  });

  it('resolves internal navigation through the same registry owner', () => {
    expect(pathForRoute('garden')).toBe('/');
    expect(pathForRoute('dataPrivacy')).toBe('/data-privacy');
  });
});
