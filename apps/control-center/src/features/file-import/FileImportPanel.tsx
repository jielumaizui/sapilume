import { SOURCE_IMPORT_ACCEPT, SOURCE_IMPORT_FORMATS, type SourceFileImportResponse } from '@sapilume/core/control-center/sources-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useRef, useState } from 'react';
import { commandErrorText } from '../../api/command-error';
import { sourcesClient } from '../../api/sources-client';
import management from '../../components/management-card.module.css';
import primitives from '../../components/primitives.module.css';
import type { StringKey } from '../../i18n';
import { translate as t } from '../../i18n';
import { useSession } from '../../session/SessionProvider';
import styles from './file-import.module.css';

const importExtensionList = SOURCE_IMPORT_FORMATS.map((format) => `.${format.fileExtension}`).join(' / ');
type ImportParserId = (typeof SOURCE_IMPORT_FORMATS)[number]['parserId'];
const FORMAT_SEMANTIC_KEYS = {
  text: 'fileImportSemanticsText',
  markdown: 'fileImportSemanticsText',
  pdf: 'fileImportSemanticsPdf',
  docx: 'fileImportSemanticsDocx',
  xlsx: 'fileImportSemanticsXlsx',
  pptx: 'fileImportSemanticsPptx',
  html: 'fileImportSemanticsHtml',
} as const satisfies Record<ImportParserId, StringKey>;

export function sourceImportDescription(locale: Locale): string {
  const separator = locale === 'zh' ? '；' : '; ';
  const formatSemantics = SOURCE_IMPORT_FORMATS.map(
    (format) => `${format.fileExtension.toUpperCase()} — ${t(FORMAT_SEMANTIC_KEYS[format.parserId], locale)}`,
  ).join(separator);
  return t('fileImportDescription', locale).replace('{formatSemantics}', formatSemantics);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

/**
 * Manual file import (F1-02, opened by F1-06): the click on "import" is the
 * operation-scoped authorization. "Import & distill" enqueues the real
 * chunked DISTILL operation — the file never goes to the model whole.
 */
export function FileImportPanel({ locale }: { locale: Locale }) {
  const { replaceDataUses } = useSession();
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<'IMPORT_ONLY' | 'IMPORT_AND_DISTILL'>('IMPORT_ONLY');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown | null>(null);
  const [result, setResult] = useState<SourceFileImportResponse | null>(null);
  const importRequestId = useRef<string | null>(null);
  const pending = useRef(false);

  useEffect(
    () => () => {
      importRequestId.current = null;
    },
    [],
  );

  const importFile = async () => {
    if (file === null || pending.current) return;
    pending.current = true;
    const requestId = importRequestId.current ?? `web-import-${crypto.randomUUID()}`;
    importRequestId.current = requestId;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const imported = await sourcesClient.importSourceFile({
        importRequestId: requestId,
        file,
        mode,
      });
      if (importRequestId.current !== requestId) return;
      importRequestId.current = null;
      setResult(imported);
      replaceDataUses(imported.dataUses);
      setFile(null);
    } catch (failure) {
      if (importRequestId.current === requestId) setError(() => failure);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const fileFieldLabel = `${t('fileImportFileLabel', locale)} (${importExtensionList})`;

  return (
    <section className={management.card} aria-labelledby="file-import-heading">
      <div className={styles.sectionHeading}>
        <div>
          <p className={primitives.eyebrow}>F1</p>
          <h2 id="file-import-heading">{t('fileImportTitle', locale)}</h2>
          <p>{sourceImportDescription(locale)}</p>
        </div>
      </div>
      <div className={styles.form}>
        <label>
          <span>{fileFieldLabel}</span>
          <input
            aria-label={fileFieldLabel}
            type="file"
            accept={SOURCE_IMPORT_ACCEPT}
            onChange={(event) => {
              importRequestId.current = null;
              setFile(event.target.files?.[0] ?? null);
              event.target.value = '';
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
              onChange={() => {
                importRequestId.current = null;
                setMode('IMPORT_ONLY');
                setResult(null);
                setError(null);
              }}
            />
            {t('fileImportOnlyLabel', locale)}
          </label>
          <label>
            <input
              type="radio"
              name="file-import-mode"
              data-testid="file-import-mode-distill"
              checked={mode === 'IMPORT_AND_DISTILL'}
              onChange={() => {
                importRequestId.current = null;
                setMode('IMPORT_AND_DISTILL');
                setResult(null);
                setError(null);
              }}
            />
            {t('fileImportDistillLabel', locale)}
          </label>
        </fieldset>
        {file !== null ? (
          <p className={styles.fileSummary}>
            {file.name} · {formatBytes(file.size)} · {mode === 'IMPORT_AND_DISTILL' ? t('fileImportDistillLabel', locale) : t('fileImportOnlyLabel', locale)}
          </p>
        ) : null}
        <div>
          <button type="button" disabled={busy || file === null} onClick={() => void importFile()}>
            {busy ? t('fileImportBusy', locale) : t('fileImportAction', locale)}
          </button>
        </div>
        {error !== null ? <p role="alert">{commandErrorText(error, locale)}</p> : null}
        {result !== null ? (
          <div className={styles.resultCard} data-testid="file-import-result">
            <h3>{result.outcome === 'REPLAYED' ? t('fileImportReplayedTitle', locale) : t('fileImportCommittedTitle', locale)}</h3>
            <dl>
              <dt>{t('fileImportCanonicalBytes', locale)}</dt>
              <dd>{formatBytes(result.canonicalByteLength)}</dd>
              <dt>{t('fileImportOriginalBytes', locale)}</dt>
              <dd>{formatBytes(result.originalByteLength)}</dd>
              <dt>{t('fileImportTransform', locale)}</dt>
              <dd>
                {result.transformCode === 'UTF8_BOM_STRIPPED'
                  ? t('fileImportTransformBom', locale)
                  : result.transformCode === 'PARSED'
                    ? t('fileImportTransformParsed', locale)
                    : t('fileImportTransformIdentity', locale)}
              </dd>
            </dl>
            {result.distillationOperationId !== null ? <p data-testid="file-import-distill-queued">{t('fileImportDistillQueued', locale)}</p> : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
