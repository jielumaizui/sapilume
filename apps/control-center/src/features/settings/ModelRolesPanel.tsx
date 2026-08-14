import { useEffect, useState } from 'react';
import type { Locale } from '@sapilume/core/user-control-contract';
import type { ModelProfilesOverviewResponse } from '@sapilume/core/control-center/user-control-contract';
import { userControlClient } from '../../api/user-control-client';
import { commandErrorText } from '../../api/command-error';
import { translate as t } from '../../i18n';
import { ModelProfileCard } from './ModelProfileCard';
import { ModelRoleUnavailableCard } from './ModelRoleUnavailableCard';

type Overview = ModelProfilesOverviewResponse['profiles'];

/**
 * The three SapilumeModelRole cards (P2-02A), all driven by the real
 * GET /api/v1/model-profiles overview: the LLM card is fully functional;
 * EMBEDDING/RERANKER render their true stored state (unconfigured in this
 * build) instead of a static placeholder.
 */
export function ModelRolesPanel({ locale }: { locale: Locale }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        setOverview(await userControlClient.modelProfilesOverview());
      } catch (failure) {
        setError(() => failure);
      }
    })();
  }, []);

  if (error !== null) {
    return <p role="alert">{commandErrorText(error, locale)}</p>;
  }
  if (overview === null) {
    return <p>{t('loading', locale)}</p>;
  }
  return (
    <>
      <ModelProfileCard locale={locale} initialProfile={overview.llm} />
      <ModelRoleUnavailableCard locale={locale} role="EMBEDDING" profile={overview.embedding} />
      <ModelRoleUnavailableCard locale={locale} role="RERANKER" profile={overview.reranker} />
    </>
  );
}
