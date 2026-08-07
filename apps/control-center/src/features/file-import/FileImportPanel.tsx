import { useRef, useState } from 'react';
import type { SourceFileImportResponse } from '@sapilume/core/control-center-contract';
import type { Locale, ProjectState } from '@sapilume/core/user-control-contract';
import { commandErrorText } from '../../api/command-error';
import { controlCenterClient } from '../../api/control-center-client';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import styles from './file-import.module.css';

function formatBytes(bytes: number, locale: Locale): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB${locale === 'zh' ? '' : ''}`;
}

/**
 * Manual file import (F1-02, opened by F1-06): the click on "import" is the
 * operation-scoped authorization. "Import & distill" enqueues the real
 * chunked DISTILL operation — the file never goes to the model whole.
 */
export function FileImportPanel({
  locale,
  projects,
  currentProjectId,
}: {
  locale: Locale;
  projects: readonly ProjectState[];
  currentProjectId: string | null;
}) {
  const { replaceDataUses } = useSession();
  const [projectId, setProjectId] = useState<string>(currentProjectId ?? projects[0]?.projectId ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<'IMPORT_ONLY' | 'IMPORT_AND_DISTILL'>('IMPORT_ONLY');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [result, setResult] = useState<SourceFileImportResponse | null>(null);
  const requestCounter = useRef(0);

  const importFile = async () => {
    if (file === null || projectId === '') return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      requestCounter.current += 1;
      const imported = await controlCenterClient.importSourceFile({
        projectId,
        importRequestId: `web-import-${Date.now().toString(36)}-${requestCounter.current}`,
        file,
        mode,
      });
      setResult(imported);
      replaceDataUses(imported.dataUses);
      setFile(null);
    } catch (failure) {
      setError(() => failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={management.card} aria-labelledby="file-import-heading">
      <div className={styles.sectionHeading}>
        <div>
          <p className={primitives.eyebrow}>F1</p>
          <h2 id="file-import-heading">{t('fileImportTitle', locale)}</h2>
          <p>{t('fileImportDescription', locale)}</p>
        </div>
      </div>
      {projects.length === 0 ? (
        <p className={styles.emptyHint}>{t('fileImportNoProject', locale)}</p>
      ) : (
        <div className={styles.form}>
          <label>
            <span>{t('fileImportProjectLabel', locale)}</span>
            <select
              aria-label={t('fileImportProjectLabel', locale)}
              value={projectId}
              onChange={(event) => setProjectId(event.target.value)}
            >
              {projects.map((project) => (
                <option key={project.projectId} value={project.projectId}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('fileImportFileLabel', locale)}</span>
            <input
              aria-label={t('fileImportFileLabel', locale)}
              type="file"
              accept=".txt,.md,text/plain,text/markdown"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setResult(null);
                setError(null);
              }}
            />
          </label>
          <fieldset>
            <legend>{t('fileImportModeLabel', locale)}</legend>
            <label>
              <input
                type="radio"
                name="file-import-mode"
                checked={mode === 'IMPORT_ONLY'}
                onChange={() => setMode('IMPORT_ONLY')}
              />
              {t('fileImportOnlyLabel', locale)}
            </label>
            <label>
              <input
                type="radio"
                name="file-import-mode"
                data-testid="file-import-mode-distill"
                checked={mode === 'IMPORT_AND_DISTILL'}
                onChange={() => setMode('IMPORT_AND_DISTILL')}
              />
              {t('fileImportDistillLabel', locale)}
            </label>
          </fieldset>
          {file !== null ? (
            <p className={styles.fileSummary}>
              {file.name} · {formatBytes(file.size, locale)} ·{' '}
              {mode === 'IMPORT_AND_DISTILL'
                ? t('fileImportDistillLabel', locale)
                : t('fileImportOnlyLabel', locale)}
            </p>
          ) : null}
          <div>
            <button
              type="button"
              disabled={busy || file === null || projectId === ''}
              onClick={() => void importFile()}
            >
              {busy ? t('fileImportBusy', locale) : t('fileImportAction', locale)}
            </button>
          </div>
          {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
          {result !== null ? (
            <div className={styles.resultCard} data-testid="file-import-result">
              <h3>
                {result.outcome === 'REPLAYED'
                  ? t('fileImportReplayedTitle', locale)
                  : t('fileImportCommittedTitle', locale)}
              </h3>
              <dl>
                <dt>{t('fileImportCanonicalBytes', locale)}</dt>
                <dd>{formatBytes(result.canonicalByteLength, locale)}</dd>
                <dt>{t('fileImportOriginalBytes', locale)}</dt>
                <dd>{formatBytes(result.originalByteLength, locale)}</dd>
                <dt>{t('fileImportTransform', locale)}</dt>
                <dd>
                  {result.transformCode === 'UTF8_BOM_STRIPPED'
                    ? t('fileImportTransformBom', locale)
                    : t('fileImportTransformIdentity', locale)}
                </dd>
              </dl>
              {result.distillationOperationId !== null ? (
                <p data-testid="file-import-distill-queued">{t('fileImportDistillQueued', locale)}</p>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
