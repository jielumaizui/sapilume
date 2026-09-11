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
    labelKey: 'navigationAgents',
    titleKey: 'agentsTitle',
    narrativeTitleKey: 'agentsNarrativeTitle',
    eyebrow: 'AGENTS & TASKS',
    load: () => import('../pages/AgentsPage'),
  },
  {
    id: 'dataPrivacy',
    path: pathForRoute('dataPrivacy'),
    group: 'system',
    labelKey: 'dataPrivacyTitle',
    titleKey: 'dataPrivacyTitle',
    narrativeTitleKey: 'privacyNarrativeTitle',
    eyebrow: 'DATA & PRIVACY',
    load: () => import('../pages/DataPrivacyPage'),
  },
  {
    id: 'settings',
    path: pathForRoute('settings'),
    group: 'system',
    labelKey: 'settingsTitle',
    titleKey: 'settingsTitle',
    narrativeTitleKey: 'settingsNarrativeTitle',
    eyebrow: 'SETTINGS · GARDEN RHYTHM',
    load: () => import('../pages/SettingsPage'),
  },
  {
    id: 'system',
    path: pathForRoute('system'),
    group: 'system',
    labelKey: 'systemTitle',
    titleKey: 'systemTitle',
    narrativeTitleKey: 'systemNarrativeTitle',
    eyebrow: 'SYSTEM / DIAGNOSTICS',
    load: () => import('../pages/SystemPage'),
  },
] as const;

export function routeForPath(pathname: string): ControlCenterRoute | undefined {
  return CONTROL_CENTER_ROUTES.find((route) => matchPath({ path: route.path, end: true, caseSensitive: true }, pathname) !== null);
}
