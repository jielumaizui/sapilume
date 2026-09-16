import type { ComponentType } from 'react';
import { matchPath } from 'react-router';
import type { StringKey } from '../i18n';
import type { PageEntryProps } from '../pages/page-entry';
import { pathForRoute, type RouteId, type RoutePath } from './route-paths';

export type NavigationGroup = 'today' | 'cognition' | 'run' | 'system';

export interface ControlCenterRoute {
  readonly id: RouteId;
  readonly path: RoutePath;
  readonly group: NavigationGroup;
  readonly navigationIndex: string;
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
    path: pathForRoute('sources'),
    group: 'cognition',
    navigationIndex: '02',
    labelKey: 'navigationSources',
    titleKey: 'sourcesTitle',
    narrativeTitleKey: 'sourcesNarrativeTitle',
    eyebrow: 'SOURCES · RAW RECORDS',
    load: () => import('../pages/SourcesPage'),
  },
  {
    id: 'workshop',
    path: pathForRoute('workshop'),
    group: 'cognition',
    navigationIndex: '03',
    labelKey: 'navigationWorkshop',
    titleKey: 'workshopTitle',
    narrativeTitleKey: 'workshopNarrativeTitle',
    eyebrow: 'COGNITION WORKSHOP · WHITE BOX',
    load: () => import('../pages/CognitionWorkshopPage'),
  },
  {
    id: 'hive',
    path: pathForRoute('hive'),
    group: 'cognition',
    navigationIndex: '04',
    labelKey: 'navigationHive',
    titleKey: 'hiveTitle',
    narrativeTitleKey: 'hiveNarrativeTitle',
    eyebrow: 'COGNITION HIVE · WIKI PROJECTION',
    load: () => import('../pages/CognitionHivePage'),
  },
  {
    id: 'garden',
    path: pathForRoute('garden'),
    group: 'today',
    navigationIndex: '01',
    labelKey: 'navigationGarden',
    titleKey: 'gardenTitle',
    narrativeTitleKey: 'gardenNarrativeTitle',
    eyebrow: 'GARDEN OVERVIEW',
    load: () => import('../pages/GardenPage'),
  },
  {
    id: 'agents',
    path: pathForRoute('agents'),
    group: 'run',
    navigationIndex: '05',
    labelKey: 'navigationAgents',
    titleKey: 'agentsTitle',
    narrativeTitleKey: 'agentsNarrativeTitle',
    eyebrow: 'AGENTS & TASKS',
    load: () => import('../pages/AgentsPage'),
  },
  {
    id: 'improvements',
    path: pathForRoute('improvements'),
    group: 'run',
    navigationIndex: '06',
    labelKey: 'navigationImprovements',
    titleKey: 'navigationImprovements',
    narrativeTitleKey: 'navigationImprovements',
    eyebrow: 'LOCAL',
    load: () => import('../pages/ImprovementsPage'),
  },
  {
    id: 'dataPrivacy',
    path: pathForRoute('dataPrivacy'),
    group: 'system',
    navigationIndex: '07',
    labelKey: 'dataPrivacyTitle',
    titleKey: 'dataPrivacyTitle',
    narrativeTitleKey: 'privacyNarrativeTitle',
    eyebrow: 'DATA & PRIVACY',
    load: () => import('../pages/DataPrivacyPage'),
  },
  {
    id: 'system',
    path: pathForRoute('system'),
    group: 'system',
    navigationIndex: '08',
    labelKey: 'systemTitle',
    titleKey: 'systemTitle',
    narrativeTitleKey: 'systemNarrativeTitle',
    eyebrow: 'SYSTEM / DIAGNOSTICS',
    load: () => import('../pages/SystemPage'),
  },
  {
    id: 'settings',
    path: pathForRoute('settings'),
    group: 'system',
    navigationIndex: '09',
    labelKey: 'settingsTitle',
    titleKey: 'settingsTitle',
    narrativeTitleKey: 'settingsNarrativeTitle',
    eyebrow: 'SETTINGS · GARDEN RHYTHM',
    load: () => import('../pages/SettingsPage'),
  },
] as const;

export function routeForPath(pathname: string): ControlCenterRoute | undefined {
  return CONTROL_CENTER_ROUTES.find((route) => matchPath({ path: route.path, end: true, caseSensitive: true }, pathname) !== null);
}
