import { useEffect, useState } from 'react';
import type { ConfigurationEntryView } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { ApiCommandError, controlCenterClient } from '../../api/control-center-client';
import { translate as t } from '../../i18n';
import styles from './settings.module.css';

const DISTILLATION_KEYS = [
  'distillation.target_input_tokens',
  'distillation.system_reserve_tokens',
  'distillation.output_reserve_tokens',
  'distillation.overlap_tokens',
  'distillation.max_parallel_chunks',
] as const;

const KEY_LABELS: Record<(typeof DISTILLATION_KEYS)[number], Parameters<typeof t>[0]> = {
  'distillation.target_input_tokens': 'settingsDistillTargetLabel',
  'distillation.system_reserve_tokens': 'settingsDistillSystemReserveLabel',
  'distillation.output_reserve_tokens': 'settingsDistillOutputReserveLabel',
  'distillation.overlap_tokens': 'settingsDistillOverlapLabel',
  'distillation.max_parallel_chunks': 'settingsDistillParallelLabel',
};

/**
 * The five F1-06 distillation.* keys: AUTO by default with the resolved
 * effective number always shown; a manual override saves through the owner
 * typed command with the expected-revision CAS, exactly like the file key.
 */
export function DistillationConfigCard({ locale }: { locale: Locale }) {
  const [entries, setEntries] = useState<readonly ConfigurationEntryView[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<unknown | null>(null);
  const [conflictKey, setConflictKey] = useState<string | null>(null);

  const reload = async () => {
    const all = await controlCenterClient.configurationCatalog();
    const mine = DISTILLATION_KEYS.map((key) => all.find((entry) => entry.key === key)).filter(
      (entry): entry is ConfigurationEntryView => entry !== undefined,
    );
    setEntries(mine);
    setDrafts(
      Object.fromEntries(
        mine.map((entry) => [entry.key, String(entry.savedValue ?? entry.effectiveValue ?? '')]),
      ),
    );
    setConflictKey(null);
  };

  useEffect(() => {
    void reload().catch((failure) => setError(() => failure));
  }, []);

  const save = async (entry: ConfigurationEntryView) => {
    const raw = (drafts[entry.key] ?? '').trim();
    setBusyKey(entry.key);
    setError(null);
    setConflictKey(null);
    try {
      // An empty field restores AUTO; a number saves the manual override.
      const next =
        raw === ''
          ? await controlCenterClient.resetConfiguration(entry.key, entry.revision)
          : await controlCenterClient.changeConfiguration([
              { key: entry.key, value: Number(raw), expectedRevision: entry.revision },
            ]);
      const updated = next.find((candidate) => candidate.key === entry.key);
      setEntries((current) =>
        current.map((candidate) => (candidate.key === entry.key ? (updated ?? candidate) : candidate)),
      );
      if (updated !== undefined) {
        setDrafts((current) => ({
          ...current,
          [entry.key]: String(updated.savedValue ?? updated.effectiveValue ?? ''),
        }));
      }
    } catch (failure) {
      setError(() => failure);
      if (failure instanceof ApiCommandError && failure.code === 'CONFIGURATION_REVISION_CONFLICT') {
        setConflictKey(entry.key);
      }
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <section className={styles.languageCard} aria-labelledby="distillation-config-heading">
      <div>
        <p>{t('settingsFilesEyebrow', locale)}</p>
        <h2 id="distillation-config-heading">{t('settingsDistillTitle', locale)}</h2>
        <p>{t('settingsDistillDescription', locale)}</p>
      </div>
      {entries.length === 0 && error === null ? (
        <p>{t('loading', locale)}</p>
      ) : (
        <div className={styles.preferenceGrid}>
          {entries.map((entry) => (
            <div key={entry.key}>
              <label>
                <span>
                  {t(KEY_LABELS[entry.key as (typeof DISTILLATION_KEYS)[number]], locale)} (
                  {entry.unit})
                </span>
                <small>
                  {entry.defaultMode === 'AUTO'
                    ? t('settingsDistillAutoMeta', locale)
                        .replace('{min}', String(entry.hardMinimum))
                        .replace('{max}', String(entry.hardMaximum))
                    : t('settingsFileMaxSizeMeta', locale)
                        .replace('{min}', String(entry.hardMinimum))
                        .replace('{max}', String(entry.hardMaximum))
                        .replace('{default}', String(entry.defaultValue))}
                </small>
                <input
                  aria-label={t(KEY_LABELS[entry.key as (typeof DISTILLATION_KEYS)[number]], locale)}
                  type="number"
                  min={entry.hardMinimum}
                  max={entry.hardMaximum}
                  step={1}
                  placeholder={t('settingsDistillAutoPlaceholder', locale)}
                  value={drafts[entry.key] ?? ''}
                  onChange={(event) =>
                    setDrafts((current) => ({ ...current, [entry.key]: event.target.value }))
                  }
                />
              </label>
              <p className={styles.scopeHint}>
                {t('settingsDistillFacts', locale)
                  .replace(
                    '{saved}',
                    entry.savedValue === null ? t('settingsDistillAutoShort', locale) : String(entry.savedValue),
                  )
                  .replace(
                    '{effective}',
                    entry.effectiveValue === null
                      ? t('settingsDistillNeedsModel', locale)
                      : String(entry.effectiveValue),
                  )
                  .replace('{apply}', entry.applyMode)
                  .replace('{owner}', entry.owner)
                  .replace('{revision}', String(entry.revision))}
              </p>
              <button
                type="button"
                disabled={busyKey === entry.key}
                onClick={() => void save(entry)}
              >
                {t('settingsDistillSave', locale)}
              </button>
            </div>
          ))}
          {error !== null ? (
            <p role="alert" data-testid="distillation-config-error">
              {commandErrorText(error, locale)}
              {conflictKey !== null ? (
                <>
                  {' '}
                  <button type="button" onClick={() => void reload()}>
                    {t('settingsConfigReload', locale)}
                  </button>
                </>
              ) : null}
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
