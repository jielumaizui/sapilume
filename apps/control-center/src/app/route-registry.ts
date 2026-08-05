import type { ComponentType } from 'react';
import type { Locale } from '@sapilume/core/user-control-contract';

export type RouteId = 'garden' | 'agents' | 'dataPrivacy' | 'settings' | 'system';
export type NavigationGroup = 'today' | 'run' | 'system';
export type BilingualText = Readonly<Record<Locale, string>>;

export interface ControlCenterRoute {
  readonly id: RouteId;
  readonly path: '/' | '/agents' | '/data-privacy' | '/settings' | '/system';
  readonly group: NavigationGroup;
  readonly label: BilingualText;
  readonly title: BilingualText;
  readonly load: () => Promise<{ default: ComponentType }>;
}

export const NAVIGATION_GROUP_LABELS: Readonly<Record<NavigationGroup, BilingualText>> = {
  today: { zh: '今日', en: 'Today' },
  run: { zh: '运行', en: 'Run' },
  system: { zh: '系统', en: 'System' },
};

export const CONTROL_CENTER_ROUTES: readonly ControlCenterRoute[] = [
  {
    id: 'garden',
    path: '/',
    group: 'today',
    label: { zh: '首页', en: 'Garden' },
    title: { zh: '晨光花园', en: 'Lumen Garden' },
    load: () => import('../features/garden/GardenPage'),
  },
  {
    id: 'agents',
    path: '/agents',
    group: 'run',
    label: { zh: 'Agent', en: 'Agents' },
    title: { zh: 'Agent 接入', en: 'Agents' },
    load: () => import('../features/agents/AgentsPage'),
  },
  {
    id: 'dataPrivacy',
    path: '/data-privacy',
    group: 'system',
    label: { zh: '数据与隐私', en: 'Data & Privacy' },
    title: { zh: '数据与隐私', en: 'Data & Privacy' },
    load: () => import('../features/data-privacy/DataPrivacyPage'),
  },
  {
    id: 'settings',
    path: '/settings',
    group: 'system',
    label: { zh: '系统设置', en: 'Settings' },
    title: { zh: '系统设置', en: 'Settings' },
    load: () => import('../features/settings/SettingsPage'),
  },
  {
    id: 'system',
    path: '/system',
    group: 'system',
    label: { zh: '系统与诊断', en: 'System & Diagnostics' },
    title: { zh: '系统与诊断', en: 'System & Diagnostics' },
    load: () => import('../features/system/SystemPage'),
  },
] as const;

export function routeForPath(pathname: string): ControlCenterRoute | undefined {
  return CONTROL_CENTER_ROUTES.find((route) => route.path === pathname);
}

export function routeForId(id: RouteId): ControlCenterRoute {
  const route = CONTROL_CENTER_ROUTES.find((candidate) => candidate.id === id);
  if (route === undefined) {
    throw new Error(`missing Control Center route: ${id}`);
  }
  return route;
}
