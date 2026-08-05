import { describe, expect, it } from 'vitest';
import { CONTROL_CENTER_ROUTES } from './route-registry';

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

  it('has unique paths and complete bilingual navigation metadata', () => {
    expect(new Set(CONTROL_CENTER_ROUTES.map((route) => route.path)).size).toBe(
      CONTROL_CENTER_ROUTES.length,
    );
    for (const route of CONTROL_CENTER_ROUTES) {
      expect(route.label.zh.length, `${route.id}.label.zh`).toBeGreaterThan(0);
      expect(route.label.en.length, `${route.id}.label.en`).toBeGreaterThan(0);
      expect(route.title.zh.length, `${route.id}.title.zh`).toBeGreaterThan(0);
      expect(route.title.en.length, `${route.id}.title.en`).toBeGreaterThan(0);
      expect(route.load).toBeTypeOf('function');
    }
  });

  it('does not register future cognition or operation pages before their owners exist', () => {
    expect(CONTROL_CENTER_ROUTES.map((route) => route.path)).not.toEqual(
      expect.arrayContaining(['/sources', '/workshop', '/hive', '/operations', '/improvements']),
    );
  });
});
