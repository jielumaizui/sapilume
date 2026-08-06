import { useEffect, useState } from 'react';
import type { ConfigurationEntryView } from '@sapilume/core/control-center-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { ApiCommandError, controlCenterClient } from '../../api/control-center-client';
import { translate as t } from '../../i18n';
import styles from './settings.module.css';

/**
 * The one registered F1-02 key (file.max_size_mib): saved value, effective
 * value, default, unit, range, hard boundary, owner, apply mode, revision
 * and restore-default, all through the typed CAS route.
 */
export function FileConfigCard({ locale }: { locale: Locale }) {
  const [entry, setEntry] = useState<ConfigurationEntryView | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [conflict, setConflict] = useState(false);

  const reload = async () => {
    const entries = await controlCenterClient.configurationCatalog();
    const next = entries.find((candidate) => candidate.key === 'file.max_size_mib') ?? null;
    setEntry(next);
    setDraft(next === null ? '' : String(next.savedValue ?? next.effectiveValue));
    setConflict(false);
  };

  useEffect(() => {
    void reload().catch((failure) => setError(() => failure));
  }, []);

  const save = async () => {
    if (entry === null) return;
    const value = Number(draft);
    setBusy(true);
    setError(null);
    setConflict(false);
    try {
      const entries = await controlCenterClient.changeConfiguration([
        { key: entry.key, value, expectedRevision: entry.revision },
      ]);
      setEntry(entries.find((candidate) => candidate.key === entry.key) ?? null);
    } catch (failure) {
      setError(() => failure);
      if (failure instanceof ApiCommandError && failure.code === 'CONFIGURATION_REVISION_CONFLICT') {
        setConflict(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (entry === null) return;
    setBusy(true);
    setError(null);
    setConflict(false);
    try {
      const entries = await controlCenterClient.resetConfiguration(entry.key, entry.revision);
      setEntry(entries.find((candidate) => candidate.key === entry.key) ?? null);
    } catch (failure) {
      setError(() => failure);
      if (failure instanceof ApiCommandError && failure.code === 'CONFIGURATION_REVISION_CONFLICT') {
        setConflict(true);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={styles.languageCard} aria-labelledby="file-config-heading">
      <div>
        <p>{t('settingsFilesEyebrow', locale)}</p>
        <h2 id="file-config-heading">{t('settingsFileConfigTitle', locale)}</h2>
        <p>{t('settingsFileConfigDescription', locale)}</p>
      </div>
      {entry === null ? (
        <p>{t('loading', locale)}</p>
      ) : (
        <div className={styles.preferenceGrid}>
          <label>
            <span>
              {t('settingsFileMaxSizeLabel', locale)} ({entry.unit})
            </span>
            <small>
              {t('settingsFileMaxSizeMeta', locale)
                .replace('{min}', String(entry.hardMinimum))
                .replace('{max}', String(entry.hardMaximum))
                .replace('{default}', String(entry.defaultValue))}
            </small>
            <input
              aria-label={t('settingsFileMaxSizeLabel', locale)}
              type="number"
              min={entry.hardMinimum}
              max={entry.hardMaximum}
              step={1}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          </label>
          <div>
            <p className={styles.scopeHint}>
              {t('settingsConfigFacts', locale)
                .replace('{saved}', entry.savedValue === null ? '—' : String(entry.savedValue))
                .replace('{effective}', String(entry.effectiveValue))
                .replace('{apply}', entry.applyMode)
                .replace('{owner}', entry.owner)
                .replace('{revision}', String(entry.revision))}
            </p>
            <button type="button" disabled={busy} onClick={() => void save()}>
              {t('settingsConfigSave', locale)}
            </button>{' '}
            <button type="button" disabled={busy} onClick={() => void reset()}>
              {t('settingsConfigReset', locale)}
            </button>
          </div>
          {error !== null ? (
            <p role="alert" data-testid="file-config-error">
              {commandErrorText(error, locale)}
              {conflict ? (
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
