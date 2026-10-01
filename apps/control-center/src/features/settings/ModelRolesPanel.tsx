import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { ModelProfilesOverviewResponse } from '@sapilume/core/control-center/user-control-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useCallback, useEffect, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { modelProfileClient } from '../../api/model-profile-client';
import { translate as t } from '../../i18n';
import { ModelProfileCard } from './ModelProfileCard';

type Overview = ModelProfilesOverviewResponse['profiles'];

/**
 * Renders each model role from the original profile overview; LLM can show
 * an active profile and two backups.
 */
export function ModelRolesPanel({ locale, platform }: { locale: Locale; platform: ControlCenterSession['platform'] }) {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [addingBackup, setAddingBackup] = useState(false);

  const refresh = useCallback(() => {
    void modelProfileClient.modelProfilesOverview().then(
      (next) => {
        setOverview(next);
        setAddingBackup(false);
        setError(null);
      },
      (failure) => setError(() => failure),
    );
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (error !== null) {
    return <p role="alert">{commandErrorText(error, locale)}</p>;
  }
  if (overview === null) {
    return <p>{t('loading', locale)}</p>;
  }
  return (
    <>
      {overview.llm.active === null && overview.llm.backups.length > 0 ? (
        <p>{locale === 'zh' ? '当前没有生效的语言模型。' : 'No language model is active.'}</p>
      ) : null}
      <ModelProfileCard
        key="primary-llm"
        locale={locale}
        platform={platform}
        role="LLM"
        initialProfile={overview.llm.active ?? overview.llm.backups[0] ?? null}
        removable={overview.llm.active === null && overview.llm.backups.length > 0}
        onChanged={refresh}
      />
      {(overview.llm.active === null ? overview.llm.backups.slice(1) : overview.llm.backups).map((profile, index) => (
        <ModelProfileCard
          key={profile.profileId}
          cardKey={`backup-${overview.llm.active === null ? index + 1 : index}`}
          locale={locale}
          platform={platform}
          role="LLM"
          initialProfile={profile}
          removable
          onChanged={refresh}
        />
      ))}
      {overview.llm.backups.length < 2 && (overview.llm.active !== null || overview.llm.backups.length > 0) ? (
        addingBackup ? (
          <ModelProfileCard
            key="new-llm-backup"
            cardKey="new-backup"
            locale={locale}
            platform={platform}
            role="LLM"
            initialProfile={null}
            onChanged={refresh}
          />
        ) : (
          <button type="button" onClick={() => setAddingBackup(true)}>
            {locale === 'zh' ? '添加备用模型' : 'Add backup model'}
          </button>
        )
      ) : null}
      <ModelProfileCard
        locale={locale}
        platform={platform}
        role="EMBEDDING"
        initialProfile={overview.embedding.backups[0] ?? overview.embedding.active}
        onChanged={refresh}
      />
      <ModelProfileCard
        locale={locale}
        platform={platform}
        role="RERANKER"
        initialProfile={overview.reranker.backups[0] ?? overview.reranker.active}
        onChanged={refresh}
      />
    </>
  );
}
