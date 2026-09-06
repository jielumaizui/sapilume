import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { ModelProfilesOverviewResponse } from '@sapilume/core/control-center/user-control-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { userControlClient } from '../../api/user-control-client';
import { translate as t } from '../../i18n';
import { ModelProfileCard } from './ModelProfileCard';

type Overview = ModelProfilesOverviewResponse['profiles'];

/**
 * The three SapilumeModelRole cards (P2-02A), all driven by the real
 * GET /api/v1/model-profiles overview.
 */
export function ModelRolesPanel({ locale, platform }: { locale: Locale; platform: ControlCenterSession['platform'] }) {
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
      <ModelProfileCard locale={locale} platform={platform} role="LLM" initialProfile={overview.llm} />
      <ModelProfileCard locale={locale} platform={platform} role="EMBEDDING" initialProfile={overview.embedding} />
      <ModelProfileCard locale={locale} platform={platform} role="RERANKER" initialProfile={overview.reranker} />
    </>
  );
}
