import { SOURCE_IMPORT_ACCEPT } from '@sapilume/core/control-center/sources-contract';
import type { RefObject } from 'react';
import { commandErrorText } from '../../api/command-error';
import { Dialog } from '../../components/Dialog';
import inspector from '../../components/inspector-content.module.css';
import { translate as t } from '../../i18n';
import type { DeleteDialogState, DeleteOperation, DeletePreview, SourceDetail, SourceFolders } from './source-inspector-model';

export function SourceDeletionStatus(input: {
  readonly operation: NonNullable<DeleteOperation>;
  readonly locale: 'zh' | 'en';
  readonly busy: boolean;
  readonly warning: 'ACTIVITY_LOG_WRITE_FAILED' | null;
  readonly commandError: unknown | null;
  readonly observationError: unknown | null;
  readonly observation: { readonly kind: 'IDLE' | 'POLLING' } | { readonly kind: 'PAUSED'; readonly reason: 'PAGE_HIDDEN' | 'AUTOMATIC_WINDOW_EXHAUSTED' };
  readonly onRetry: () => void;
  readonly onRecheck: () => void;
}) {
  const { operation, locale } = input;
  return (
    <div className={inspector.stack}>
      <p role="status">
        {operation.completed
          ? t('sourceDeleteComplete', locale)
          : operation.status === 'failed'
            ? t('sourceDeleteFailed', locale)
            : t('sourceDeleteProcessing', locale)}
      </p>
      <p>
        {operation.operationKind === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'
          ? locale === 'zh'
            ? '只依赖该来源的认知已撤回。'
            : 'Cognitions exclusively based on this Source were retracted.'
          : locale === 'zh'
            ? '认知会保留；来源可用性将显示为缺失或降级。'
            : 'Cognition is preserved; provenance becomes missing or degraded.'}
      </p>
      {input.warning === null ? null : <p role="status">{t('sourceDeleteActivityLogWarning', locale)}</p>}
      {operation.failure === null ? null : (
        <p role="alert">
          {operation.failure.participantName}: {operation.failure.errorCode} ({operation.failure.attempts})
        </p>
      )}
      {input.commandError === null ? null : <p role="alert">{commandErrorText(input.commandError, locale)}</p>}
      {input.observationError === null ? null : (
        <p role="alert">{locale === 'zh' ? '删除已提交，但状态观察暂不可用。' : 'Deletion committed; status observation is unavailable.'}</p>
      )}
      {input.observation.kind !== 'PAUSED' ? null : (
        <div role="status" className={inspector.stack}>
          <p>
            {input.observation.reason === 'PAGE_HIDDEN'
              ? locale === 'zh'
                ? '页面在后台，已暂停状态检查；返回此页后会继续。'
                : 'Status checks paused while the page is hidden; they resume when you return.'
              : locale === 'zh'
                ? '删除仍由 Core 持久处理；自动检查已暂停，你可以手动复查。'
                : 'Core still owns the durable deletion. Automatic checks paused; you can recheck manually.'}
          </p>
          {input.observation.reason !== 'AUTOMATIC_WINDOW_EXHAUSTED' ? null : (
            <button type="button" onClick={input.onRecheck}>
              {locale === 'zh' ? '复查状态' : 'Recheck status'}
            </button>
          )}
        </div>
      )}
      {operation.status !== 'failed' ? null : (
        <div className={inspector.actionRow}>
          <button type="button" disabled={input.busy} onClick={input.onRetry}>
            {input.busy ? t('sourceDeleteRetrying', locale) : t('sourceDeleteRetry', locale)}
          </button>
        </div>
      )}
    </div>
  );
}

function SourceDeleteDialog(input: {
  readonly state: DeleteDialogState | null;
  readonly locale: 'zh' | 'en';
  readonly busy: boolean;
  readonly closeDisabled: boolean;
  readonly commandError: unknown | null;
  readonly onModeChange: (mode: DeletePreview['mode']) => void;
  readonly onPage: (cursor: number, history: number[]) => void;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}) {
  const preview = input.state?.preview ?? null;
  const page = input.state?.page ?? null;
  const { locale } = input;
  return (
    <Dialog
      open={input.state !== null}
      title={t('sourceDeleteTitle', locale)}
      closeLabel={t('dialogClose', locale)}
      closeDisabled={input.closeDisabled}
      onClose={input.onClose}
    >
      {preview === null ? (
        <p>{t('sourceDeletePreviewLoading', locale)}</p>
      ) : (
        <>
          <p>{t('sourceDeleteConfirm', locale)}</p>
          <fieldset disabled={input.busy}>
            <legend>{locale === 'zh' ? '删除方式' : 'Deletion mode'}</legend>
            <label>
              <input
                type="radio"
                checked={input.state?.mode === 'DELETE_SOURCE_KEEP_COGNITION'}
                onChange={() => input.onModeChange('DELETE_SOURCE_KEEP_COGNITION')}
              />
              {locale === 'zh' ? '仅删除来源，保留认知' : 'Delete Source, keep Cognition'}
            </label>
            <label>
              <input
                type="radio"
                checked={input.state?.mode === 'DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS'}
                onChange={() => input.onModeChange('DELETE_SOURCE_AND_EXCLUSIVE_COGNITIONS')}
              />
              {locale === 'zh' ? '同时撤回仅依赖此来源的认知' : 'Also retract exclusively based Cognitions'}
            </label>
          </fieldset>
          <dl className={inspector.factList}>
            <dt>Mode</dt>
            <dd>{preview.mode}</dd>
            {preview.mode === 'DELETE_SOURCE_KEEP_COGNITION' ? (
              <>
                <dt>Cognition</dt>
                <dd>{preview.cognitionPolicy}</dd>
                <dt>Provenance</dt>
                <dd>{preview.provenanceAfterDeletion}</dd>
              </>
            ) : (
              <>
                <dt>{locale === 'zh' ? '将撤回' : 'Will retract'}</dt>
                <dd>{preview.deleteCount}</dd>
                <dt>{locale === 'zh' ? '将降级' : 'Will degrade'}</dt>
                <dd>{preview.degradeCount}</dd>
                <dt>{locale === 'zh' ? '将保留' : 'Will keep'}</dt>
                <dd>{preview.keepCount}</dd>
                <dt>{locale === 'zh' ? '预览失效时间' : 'Preview expires'}</dt>
                <dd>{new Date(preview.expiresAtMs).toLocaleTimeString()}</dd>
              </>
            )}
          </dl>
          {preview.mode === 'DELETE_SOURCE_KEEP_COGNITION' ? (
            <p>{locale === 'zh' ? '默认删除不会撤回或改写 Cognition。' : 'Default deletion never retracts or rewrites Cognition.'}</p>
          ) : page === null || page.items.length === 0 ? (
            <p>{locale === 'zh' ? '没有仅依赖此来源的认知。' : 'No Cognition depends exclusively on this Source.'}</p>
          ) : (
            <>
              <ul>
                {page.items.map((item) => (
                  <li key={item.cognitionId}>{item.statementExcerpt}</li>
                ))}
              </ul>
              <div className={inspector.actionRow}>
                <button
                  type="button"
                  disabled={input.busy || (input.state?.history.length ?? 0) === 0}
                  onClick={() => {
                    const previous = input.state?.history.at(-1);
                    if (previous !== undefined) input.onPage(previous, input.state?.history.slice(0, -1) ?? []);
                  }}
                >
                  {locale === 'zh' ? '上一页候选项' : 'Previous candidates'}
                </button>
                <button
                  type="button"
                  disabled={input.busy || page.nextOrdinal === null}
                  onClick={() => {
                    if (page.nextOrdinal !== null) input.onPage(page.nextOrdinal, [...(input.state?.history ?? []), input.state?.cursor ?? -1]);
                  }}
                >
                  {locale === 'zh' ? '下一页候选项' : 'Next candidates'}
                </button>
              </div>
            </>
          )}
          <p>{t('sourceDeletePhysicalCleanup', locale)}</p>
        </>
      )}
      {input.state?.error == null ? null : <p role="alert">{commandErrorText(input.state.error, locale)}</p>}
      {input.commandError === null ? null : <p role="alert">{commandErrorText(input.commandError, locale)}</p>}
      <div className={inspector.dialogActions}>
        <button type="button" className="primary" disabled={input.busy || preview === null} onClick={input.onConfirm}>
          {t('sourceDeleteConfirmButton', locale)}
        </button>
        <button type="button" disabled={input.closeDisabled} onClick={input.onClose}>
          {t('sourceDeleteCancel', locale)}
        </button>
      </div>
    </Dialog>
  );
}

export function SourceInspectorView(input: {
  readonly detail: SourceDetail;
  readonly locale: 'zh' | 'en';
  readonly folders: SourceFolders;
  readonly organizationName: string;
  readonly organizationFolderId: string;
  readonly organizationError: unknown | null;
  readonly busy: boolean;
  readonly deleteCommitBusy: boolean;
  readonly commandError: unknown | null;
  readonly observationError: unknown | null;
  readonly updateCommitted: boolean;
  readonly spanCursor: string | null;
  readonly spanCursorHistory: readonly (string | null)[];
  readonly focusedSpan: RefObject<HTMLElement | null>;
  readonly deleteDialog: DeleteDialogState | null;
  readonly onOrganizationName: (value: string) => void;
  readonly onOrganizationFolder: (value: string) => void;
  readonly onSaveOrganization: () => void;
  readonly onUpdateFile: (file: File | undefined) => void;
  readonly onSpanPage: (cursor: string | null, history: Array<string | null>) => void;
  readonly onOpenDelete: () => void;
  readonly onDeleteMode: (mode: DeletePreview['mode']) => void;
  readonly onDeletePage: (cursor: number, history: number[]) => void;
  readonly onConfirmDelete: () => void;
  readonly onCloseDelete: () => void;
}) {
  const { detail, locale } = input;
  const displayedSpans =
    detail.focusedSpanId === null
      ? detail.spans
      : [...detail.spans].sort((left, right) => Number(right.evidenceSpanId === detail.focusedSpanId) - Number(left.evidenceSpanId === detail.focusedSpanId));
  const warningText = (warning: string): string => {
    if (warning === 'EXTERNAL_REFERENCE_SKIPPED') return t('sourceRepresentationWarningExternal', locale);
    if (warning === 'HTML_FOREIGN_CHARSET_IGNORED') return t('sourceRepresentationWarningCharset', locale);
    if (warning === 'UTF8_BOM_STRIPPED') return t('sourceRepresentationWarningBom', locale);
    return warning;
  };
  return (
    <div className={inspector.stack}>
      {detail.sourceKind === 'CAPABILITY_OUTPUT' ? (
        <p>
          {locale === 'zh'
            ? '由能力执行生成的分析，属于模型生成内容；不代表用户报告的事实或已解决结果。'
            : 'Analysis generated by a capability execution. This is generated content; it does not establish a user-reported fact or solved outcome.'}
        </p>
      ) : null}
      <dl className={inspector.factList}>
        <dt>{t('detailRevision', locale)}</dt>
        <dd>{detail.latestRevision?.revisionSeq ?? '—'}</dd>
        <dt>Lifecycle</dt>
        <dd>{detail.lifecycleState}</dd>
        <dt>{t('detailSourceSpans', locale)}</dt>
        <dd>{detail.evidenceSpanCount}</dd>
      </dl>
      {detail.representation === null ? null : (
        <dl className={inspector.factList} aria-label={t('sourceRepresentationTitle', locale)}>
          <dt>{t('sourceRepresentationParser', locale)}</dt>
          <dd>
            {detail.representation.parserId} v{detail.representation.parserVersion}
          </dd>
          <dt>{t('sourceRepresentationWarnings', locale)}</dt>
          <dd>{detail.representation.warnings.length === 0 ? '—' : detail.representation.warnings.map(warningText).join('; ')}</dd>
        </dl>
      )}
      {detail.web === null ? null : (
        <dl className={inspector.factList} aria-label={locale === 'zh' ? '网页来源信息' : 'Web Source details'}>
          <dt>{locale === 'zh' ? '来源方式' : 'Origin'}</dt>
          <dd>
            {detail.web.provenance === 'PORTABLE_UNTRUSTED'
              ? locale === 'zh'
                ? '从归档导入，仅供查看；不自动用于认知或 Context'
                : 'Imported from archive for inspection; not automatically used for cognition or Context'
              : locale === 'zh'
                ? '本机获取'
                : 'Fetched on this installation'}
          </dd>
          <dt>{locale === 'zh' ? '来源网址' : 'Source URL'}</dt>
          <dd>
            <a href={detail.web.canonicalUrl} target="_blank" rel="noreferrer">
              {detail.web.canonicalUrl}
            </a>
          </dd>
          <dt>{locale === 'zh' ? '抓取时间' : 'Retrieved'}</dt>
          <dd>{new Date(detail.web.retrievedAtMs).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}</dd>
          <dt>{locale === 'zh' ? '发布时间' : 'Published'}</dt>
          <dd>{detail.web.publishedAtMs === null ? '—' : new Date(detail.web.publishedAtMs).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}</dd>
          <dt>{locale === 'zh' ? '作者' : 'Author'}</dt>
          <dd>{detail.web.author ?? '—'}</dd>
          <dt>{locale === 'zh' ? '发布方' : 'Publisher'}</dt>
          <dd>{detail.web.publisher ?? '—'}</dd>
          <dt>{locale === 'zh' ? '授权类别' : 'License'}</dt>
          <dd>
            {detail.web.licensingClass === 'DECLARED_CC0'
              ? locale === 'zh'
                ? '来源声明 CC0'
                : 'Source declares CC0'
              : locale === 'zh'
                ? '导入归档未携带许可声明'
                : 'License declaration not carried by the archive'}
          </dd>
          <dt>{locale === 'zh' ? '保留方式' : 'Retention'}</dt>
          <dd>{locale === 'zh' ? '公开可读摘录' : 'Public-readable excerpt'}</dd>
          <dt>{locale === 'zh' ? '到期时间' : 'Expires'}</dt>
          <dd>{new Date(detail.web.expiresAtMs).toLocaleString(locale === 'zh' ? 'zh-CN' : 'en-US')}</dd>
        </dl>
      )}
      {detail.organization === null ? null : (
        <section>
          <h3>{locale === 'zh' ? '整理来源' : 'Organize Source'}</h3>
          <label>
            {locale === 'zh' ? '显示名称' : 'Display name'}
            <input value={input.organizationName} maxLength={512} onChange={(event) => input.onOrganizationName(event.target.value)} />
          </label>
          <label>
            {locale === 'zh' ? '文件夹' : 'Folder'}
            <select
              value={input.organizationFolderId}
              disabled={input.busy || input.organizationError !== null}
              onChange={(event) => input.onOrganizationFolder(event.target.value)}
            >
              <option value="">{locale === 'zh' ? '未归档' : 'Unfiled'}</option>
              {input.folders.map((folder) => (
                <option key={folder.folderId} value={folder.folderId}>
                  {folder.displayName}
                </option>
              ))}
            </select>
          </label>
          {input.organizationError === null ? null : <p role="alert">{commandErrorText(input.organizationError, locale)}</p>}
          <button type="button" disabled={input.busy} onClick={input.onSaveOrganization}>
            {locale === 'zh' ? '保存整理' : 'Save organization'}
          </button>
        </section>
      )}
      {detail.sourceKind !== 'FILE' || detail.latestRevision === null ? null : (
        <label>
          {locale === 'zh' ? '更新此文件来源' : 'Update this file Source'}
          <input type="file" accept={SOURCE_IMPORT_ACCEPT} disabled={input.busy} onChange={(event) => input.onUpdateFile(event.currentTarget.files?.[0])} />
        </label>
      )}
      {displayedSpans.map((span) => {
        const focused = span.evidenceSpanId === detail.focusedSpanId;
        return (
          <section
            key={span.evidenceSpanId}
            ref={focused ? input.focusedSpan : undefined}
            className={focused ? inspector.focusedEvidence : undefined}
            data-evidence-span-id={span.evidenceSpanId}
            tabIndex={focused ? -1 : undefined}
            aria-label={focused ? t('sourceFocusedEvidence', locale) : undefined}
          >
            <h3>{span.role}</h3>
            {focused ? <strong>{t('sourceFocusedEvidence', locale)}</strong> : null}
            <p>{span.quote}</p>
          </section>
        );
      })}
      {input.spanCursorHistory.length === 0 && detail.nextSpanCursor === null ? null : (
        <div className={inspector.actionRow}>
          <button
            type="button"
            disabled={input.busy || input.spanCursorHistory.length === 0}
            onClick={() => {
              const previous = input.spanCursorHistory.at(-1);
              if (previous !== undefined) input.onSpanPage(previous, input.spanCursorHistory.slice(0, -1));
            }}
          >
            {locale === 'zh' ? '上一页证据' : 'Previous evidence page'}
          </button>
          <button
            type="button"
            disabled={input.busy || detail.nextSpanCursor === null}
            onClick={() => {
              if (detail.nextSpanCursor !== null) input.onSpanPage(detail.nextSpanCursor, [...input.spanCursorHistory, input.spanCursor]);
            }}
          >
            {locale === 'zh' ? '下一页证据' : 'Next evidence page'}
          </button>
        </div>
      )}
      {input.commandError === null ? null : <p role="alert">{commandErrorText(input.commandError, locale)}</p>}
      {input.updateCommitted ? <p role="status">{locale === 'zh' ? '文件更新已提交。' : 'File update committed.'}</p> : null}
      {input.observationError === null ? null : (
        <p role="alert">{locale === 'zh' ? '更改已提交，但刷新后的详情暂不可用。' : 'The change committed, but refreshed details are unavailable.'}</p>
      )}
      <div className={inspector.actionRow}>
        <button type="button" disabled={input.busy} onClick={input.onOpenDelete}>
          {input.busy ? t('sourceDeletePreviewLoading', locale) : t('sourceDelete', locale)}
        </button>
      </div>
      <SourceDeleteDialog
        state={input.deleteDialog}
        locale={locale}
        busy={input.busy}
        closeDisabled={input.deleteCommitBusy}
        commandError={input.commandError}
        onModeChange={input.onDeleteMode}
        onPage={input.onDeletePage}
        onConfirm={input.onConfirmDelete}
        onClose={input.onCloseDelete}
      />
    </div>
  );
}
