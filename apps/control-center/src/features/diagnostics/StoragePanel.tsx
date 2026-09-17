import type { StorageSummaryResponse } from '@sapilume/core/control-center/diagnostics-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { diagnosticsClient } from '../../api/diagnostics-client';
import { pathForRoute } from '../../app/route-paths';
import primitives from '../../components/primitives.module.css';
import styles from '../../pages/system-page.module.css';

function size(bytes: number): string {
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function cleanupText(result: { expiredPacksRemoved: number; evolutionHistory: 'SPACE' | 'PROGRESS' | 'BLOCKED' }, locale: Locale): string {
  const history =
    result.evolutionHistory === 'BLOCKED'
      ? locale === 'zh'
        ? '当前历史均被引用，未删除。'
        : 'All current history is referenced; nothing was removed.'
      : result.evolutionHistory === 'PROGRESS'
        ? locale === 'zh'
          ? '改进历史已清理一批，可再次清理。'
          : 'One bounded batch of improvement history was cleaned; you can continue.'
        : locale === 'zh'
          ? '未引用改进历史已清理，或没有待清理记录。'
          : 'Unused improvement history was cleaned, or none was pending.';
  return locale === 'zh'
    ? `已清理 ${result.expiredPacksRemoved} 项到期 Pack。${history}`
    : `Removed ${result.expiredPacksRemoved} expired Pack items. ${history}`;
}

export function StoragePanel({ locale }: { locale: Locale }) {
  const [summary, setSummary] = useState<StorageSummaryResponse | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const value = await diagnosticsClient.storageSummary(controller.signal);
      if (request.current !== controller) return;
      setSummary(value);
      setLoadFailed(false);
    } catch {
      if (request.current === controller && !controller.signal.aborted) setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [refresh]);

  const cleanup = async () => {
    setBusy(true);
    setActionMessage(null);
    try {
      const receipt = await diagnosticsClient.cleanupStorage();
      setActionMessage(cleanupText(receipt, locale));
      await refresh();
    } catch {
      setActionMessage(locale === 'zh' ? '清理失败；请检查系统诊断后重试。' : 'Cleanup failed. Check System diagnostics and retry.');
    } finally {
      setBusy(false);
    }
  };

  const clearDisplayCache = async () => {
    setBusy(true);
    try {
      const { displayCache } = await import('../../display-cache/indexed-display-cache');
      await displayCache.clear();
      setActionMessage(locale === 'zh' ? '可重建展示缓存已清理。' : 'Rebuildable display cache cleared.');
    } catch {
      setActionMessage(locale === 'zh' ? '展示缓存清理失败，请重试。' : 'Display cache cleanup failed; retry.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={primitives.surfaceCard} aria-labelledby="storage-summary-heading">
      <h2 id="storage-summary-heading">{locale === 'zh' ? '本机存储' : 'Local storage'}</h2>
      {loadFailed ? (
        <p role="alert">
          {locale === 'zh' ? '容量摘要暂不可用；请重试。已保存的数据未因此改变。' : 'Storage summary is unavailable. Retry; saved data has not changed.'}
        </p>
      ) : null}
      {summary ? (
        <>
          <p>
            {locale === 'zh' ? '测量时间' : 'Measured'}: {new Date(summary.measuredAtMs).toLocaleString(locale)}
          </p>
          <p>
            {locale === 'zh' ? '数据库 / WAL' : 'Database / WAL'}: {size(summary.databaseBytes)} / {size(summary.walBytes)} ·{' '}
            {locale === 'zh' ? '可用磁盘' : 'Free disk'}: {size(summary.availableDiskBytes)}
          </p>
          <p>
            {locale === 'zh' ? '来源 / 认知 / 任务 / Pack / 评价 / 样例' : 'Sources / cognitions / Runs / Packs / evaluations / samples'}:{' '}
            {summary.counts.sources} / {summary.counts.cognitions} / {summary.counts.runs} / {summary.counts.packs} / {summary.counts.evaluations} /{' '}
            {summary.counts.samples}
          </p>
          <p>
            {locale === 'zh' ? 'Pack 留存' : 'Pack retention'}: {summary.packRetentionDays}{' '}
            {locale === 'zh' ? '天；待清理过期 Pack' : 'days; expired Packs pending cleanup'}: {summary.expiredPackCount}
          </p>
          {summary.lastCleanup ? (
            <p>
              {locale === 'zh' ? '最近清理' : 'Last cleanup'}: {new Date(summary.lastCleanup.atMs).toLocaleString(locale)} ·{' '}
              {cleanupText(summary.lastCleanup, locale)}
            </p>
          ) : null}
          {summary.warningActive ? (
            <p role="alert">
              {locale === 'zh'
                ? `数据库与 WAL 达到 ${summary.warningBudgetGiB} GiB 软提醒阈值；采集继续，内容不会自动删除。`
                : `Database and WAL reached the ${summary.warningBudgetGiB} GiB soft warning threshold. ` +
                  'Capture continues; content is not deleted automatically.'}
            </p>
          ) : null}
          <p>
            {summary.warningBudgetGiB === 0
              ? locale === 'zh'
                ? '存储软提醒已关闭。'
                : 'Storage warning is off.'
              : locale === 'zh'
                ? `存储软提醒：${summary.warningBudgetGiB} GiB；低于阈值时自动解除。`
                : `Storage warning: ${summary.warningBudgetGiB} GiB; it clears below the threshold.`}
          </p>
        </>
      ) : null}
      <div className={styles.actions}>
        <button type="button" disabled={busy} onClick={() => void refresh()}>
          {locale === 'zh' ? '刷新容量摘要' : 'Refresh storage summary'}
        </button>
        <button type="button" disabled={busy} onClick={() => void cleanup()}>
          {locale === 'zh' ? '清理到期 Pack 与未引用改进历史' : 'Clean expired Packs and unused improvement history'}
        </button>
        <button type="button" disabled={busy} onClick={() => void clearDisplayCache()}>
          {locale === 'zh' ? '清理展示缓存' : 'Clear display cache'}
        </button>
        <Link to={pathForRoute('settings')}>{locale === 'zh' ? '设置提醒阈值' : 'Set warning threshold'}</Link>
        <Link to={pathForRoute('sources')}>{locale === 'zh' ? '管理来源' : 'Manage Sources'}</Link>
        <Link to={pathForRoute('agents')}>{locale === 'zh' ? '管理任务' : 'Manage Runs'}</Link>
      </div>
      {actionMessage ? <p role="status">{actionMessage}</p> : null}
    </section>
  );
}
