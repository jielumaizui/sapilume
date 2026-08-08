import type { ComponentType } from 'react';
import { matchPath } from 'react-router';
import type { StringKey } from '../i18n';
import type { PageEntryProps } from '../pages/page-entry';

export type RouteId = 'garden' | 'sources' | 'workshop' | 'hive' | 'agents' | 'dataPrivacy' | 'settings' | 'system';
export type NavigationGroup = 'today' | 'cognition' | 'run' | 'system';

export interface ControlCenterRoute {
  readonly id: RouteId;
  readonly path: '/' | '/sources' | '/workshop' | '/hive' | '/agents' | '/data-privacy' | '/settings' | '/system';
  readonly group: NavigationGroup;
  readonly labelKey: StringKey;
  readonly titleKey: StringKey;
  readonly narrativeTitleKey: StringKey;
  readonly eyebrow: string;
  readonly load: () => Promise<{ default: ComponentType<PageEntryProps> }>;
}

export const NAVIGATION_GROUP_LABEL_KEYS: Readonly<Record<NavigationGroup, StringKey>> = {
  today: 'navigationToday',
  cognition: 'navigationCognition',
  run: 'navigationRun',
  system: 'navigationSystem',
};

export const CONTROL_CENTER_ROUTES: readonly ControlCenterRoute[] = [
  {
    id: 'sources',
    path: '/sources',
    group: 'cognition',
    labelKey: 'navigationSources',
    titleKey: 'sourcesTitle',
    narrativeTitleKey: 'sourcesNarrativeTitle',
    eyebrow: 'SOURCES · RAW RECORDS',
    load: () => import('../pages/SourcesPage'),
  },
  {
    id: 'workshop',
    path: '/workshop',
    group: 'cognition',
    labelKey: 'navigationWorkshop',
    titleKey: 'workshopTitle',
    narrativeTitleKey: 'workshopNarrativeTitle',
    eyebrow: 'COGNITION WORKSHOP · WHITE BOX',
    load: () => import('../pages/CognitionWorkshopPage'),
  },
  {
    id: 'hive',
    path: '/hive',
    group: 'cognition',
    labelKey: 'navigationHive',
    titleKey: 'hiveTitle',
    narrativeTitleKey: 'hiveNarrativeTitle',
    eyebrow: 'COGNITION HIVE · WIKI PROJECTION',
    load: () => import('../pages/CognitionHivePage'),
  },
  {
    id: 'garden',
    path: '/',
    group: 'today',
    labelKey: 'navigationGarden',
    titleKey: 'gardenTitle',
    narrativeTitleKey: 'gardenNarrativeTitle',
    eyebrow: 'GARDEN OVERVIEW',
    load: () => import('../pages/GardenPage'),
  },
  {
    id: 'agents',
    path: '/agents',
    group: 'run',
    labelKey: 'navigationAgents',
    titleKey: 'agentsTitle',
    narrativeTitleKey: 'agentsNarrativeTitle',
    eyebrow: 'AGENTS & TASKS',
    load: () => import('../pages/AgentsPage'),
  },
  {
    id: 'dataPrivacy',
    path: '/data-privacy',
    group: 'system',
    labelKey: 'dataPrivacyTitle',
    titleKey: 'dataPrivacyTitle',
    narrativeTitleKey: 'privacyNarrativeTitle',
    eyebrow: 'DATA & PRIVACY',
    load: () => import('../pages/DataPrivacyPage'),
  },
  {
    id: 'settings',
    path: '/settings',
    group: 'system',
    labelKey: 'settingsTitle',
    titleKey: 'settingsTitle',
    narrativeTitleKey: 'settingsNarrativeTitle',
    eyebrow: 'SETTINGS · GARDEN RHYTHM',
    load: () => import('../pages/SettingsPage'),
  },
  {
    id: 'system',
    path: '/system',
    group: 'system',
    labelKey: 'systemTitle',
    titleKey: 'systemTitle',
    narrativeTitleKey: 'systemNarrativeTitle',
    eyebrow: 'SYSTEM / DIAGNOSTICS',
    load: () => import('../pages/SystemPage'),
  },
] as const;

export function routeForPath(pathname: string): ControlCenterRoute | undefined {
  return CONTROL_CENTER_ROUTES.find(
    (route) =>
      matchPath({ path: route.path, end: true, caseSensitive: true }, pathname) !== null,
  );
}

export function pathForRoute(routeId: RouteId): ControlCenterRoute['path'] {
  const route = CONTROL_CENTER_ROUTES.find((candidate) => candidate.id === routeId);
  if (route === undefined) {
    throw new Error(`route registry is missing ${routeId}`);
  }
  return route.path;
}
