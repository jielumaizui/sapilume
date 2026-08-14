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
 * GET /api/v1/model-profiles overview: LLM and Embedding are functional;
 * RERANKER remains honest and unavailable until its first consumer.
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
      <ModelProfileCard locale={locale} role="LLM" initialProfile={overview.llm} />
      <ModelProfileCard locale={locale} role="EMBEDDING" initialProfile={overview.embedding} />
      <ModelRoleUnavailableCard locale={locale} role="RERANKER" profile={overview.reranker} />
    </>
  );
}
