import type { SupportBundleCreateResponse, SupportBundlePreview } from '@sapilume/core/control-center/diagnostics-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useEffect, useState } from 'react';
import { diagnosticsClient } from '../../api/diagnostics-client';
import { commandErrorText, commandWasDefinitelyRejected } from '../../api/command-error';
import primitives from '../../components/primitives.module.css';
import styles from './diagnostics.module.css';

export function SupportBundlePanel({ locale }: { locale: Locale }) {
  const copy =
    locale === 'zh'
      ? {
          eyebrow: '隐私保护',
          title: '脱敏支持包',
          description: '先预览类别，再创建一个不上送且不含正文、秘密、原始路径或稳定用户标识的本地 JSON 文件。',
          destination: '保存位置',
          placeholder: '/绝对路径/sapilume-support.json',
          preview: '预览支持包',
          create: '创建支持包',
          creating: '正在创建…',
          change: '修改目标 / 重新预览',
          created: '支持包已创建',
          unknown: '无法确认支持包是否已创建。请先检查保存位置；再次创建需要重新预览。',
        }
      : {
          eyebrow: 'Privacy protected',
          title: 'Redacted support bundle',
          description: 'Preview, then create one local JSON file. It is never uploaded and contains no content, secrets, raw paths, or stable user IDs.',
          destination: 'Save location',
          placeholder: '/absolute/path/sapilume-support.json',
          preview: 'Preview support bundle',
          create: 'Create support bundle',
          creating: 'Creating…',
          change: 'Change destination / preview again',
          created: 'Support bundle created',
          unknown: 'The bundle creation outcome is unknown. Check the save location before creating a fresh preview.',
        };
  const [preview, setPreview] = useState<SupportBundlePreview | null>(null);
  const [destinationPath, setDestinationPath] = useState('');
  const [created, setCreated] = useState<SupportBundleCreateResponse | null>(null);
  const [busy, setBusy] = useState<'preview' | 'create' | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (preview === null) return;
    const remainingMs = preview.expiresAtMs - Date.now();
    if (remainingMs <= 0) {
      setPreview(null);
      return;
    }
    const timeout = window.setTimeout(() => {
      setPreview((current) => (current?.previewId === preview.previewId ? null : current));
    }, remainingMs);
    return () => window.clearTimeout(timeout);
  }, [preview]);

  const loadPreview = async () => {
    setBusy('preview');
    setFailure(null);
    setCreated(null);
    try {
      setPreview(await diagnosticsClient.previewSupportBundle());
    } catch (error) {
      setFailure(commandErrorText(error, locale));
    } finally {
      setBusy(null);
    }
  };
  const create = async () => {
    if (preview === null) return;
    const previewId = preview.previewId;
    // The Core token is one-shot and the result may be unknown after a
    // transport failure. Remove it before submission so the UI never retries
    // or offers a second create with a consumed token.
    setPreview(null);
    setBusy('create');
    setFailure(null);
    try {
      setCreated(await diagnosticsClient.createSupportBundle(previewId, destinationPath.trim()));
    } catch (error) {
      setFailure(commandWasDefinitelyRejected(error) ? commandErrorText(error, locale) : copy.unknown);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={styles.compactSection} aria-labelledby="support-bundle-heading">
      <header className={styles.sectionHeader}>
        <div>
          <p className={primitives.eyebrow}>{copy.eyebrow}</p>
          <h2 id="support-bundle-heading">{copy.title}</h2>
        </div>
      </header>
      <p>{copy.description}</p>
      <label>
        <span>{copy.destination}</span>
        <input
          required
          type="text"
          value={destinationPath}
          disabled={busy !== null || preview !== null}
          placeholder={copy.placeholder}
          onChange={(event) => setDestinationPath(event.target.value)}
        />
      </label>
      {preview === null ? (
        <button type="button" disabled={busy !== null || destinationPath.trim().length === 0} onClick={() => void loadPreview()}>
          {copy.preview}
        </button>
      ) : (
        <div>
          <p>{preview.categories.join(' · ')}</p>
          <p>
            {preview.counts.checks} checks · {preview.counts.findings} findings · {preview.counts.events} events · ≤ {preview.maximumBytes / 1024 / 1024} MiB
          </p>
          <button type="button" disabled={busy !== null} onClick={() => void create()}>
            {busy === 'create' ? copy.creating : copy.create}
          </button>
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setPreview(null);
              setCreated(null);
              setFailure(null);
            }}
          >
            {copy.change}
          </button>
        </div>
      )}
      {created === null ? null : (
        <p aria-live="polite">
          {copy.created}: <code>{created.path}</code> ({created.bytes} bytes)
        </p>
      )}
      {failure === null ? null : <p role="alert">{failure}</p>}
    </section>
  );
}
