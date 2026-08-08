import type { Locale } from '@sapilume/core/user-control-contract';
import styles from './cognition-space.module.css';

const COPY = {
  sources: {
    zh: ['来源按 Project、时间与类型分段，只渲染当前窗口；完整数据仍由 Source owner 保存。', '条当前窗口记录'],
    en: ['Sources are segmented by project, time and type. Only the current window renders; the Source owner keeps the complete record.', 'records in the current window'],
  },
  workshop: {
    zh: ['操作按状态与 Project 聚合；工作台一次展开一项操作，不把失败流程同成功流程拼接。', '项当前操作'],
    en: ['Operations are grouped by state and project. The workbench expands one operation at a time and never splices a failed flow into success.', 'operations in the current window'],
  },
  hive: {
    zh: ['认知只在一个连续蜂巢中按视口装载；DisplayCache 是可丢弃投影，不是 Cognition 真值。', '个当前视口认知'],
    en: ['Cognition loads by viewport on one continuous hive. DisplayCache is disposable projection, never Cognition truth.', 'cognition items in this viewport'],
  },
} as const;

export function SpaceDeliveryBanner({
  kind,
  locale,
  visibleCount,
  pendingReceipts,
}: {
  kind: keyof typeof COPY;
  locale: Locale;
  visibleCount: number;
  pendingReceipts: number;
}) {
  const [description, unit] = COPY[kind][locale];
  return (
    <>
      <div className={styles.deliveryBanner}>
        <span><b>{locale === 'zh' ? '真实能力 · 增量装载' : 'Live capability · incremental delivery'}</b><br />{description}</span>
        <span className={styles.inspectHint}>{visibleCount} {unit}</span>
      </div>
      <div className={styles.loadPolicy} aria-label={locale === 'zh' ? '渐进装载策略' : 'Progressive loading policy'}>
        <div><b>{locale === 'zh' ? 'Web 启动' : 'Web startup'}</b><span>{locale === 'zh' ? '不挂载大库页面' : 'Large views stay unmounted'}</span></div>
        <div><b>{locale === 'zh' ? '打开页面' : 'Open page'}</b><span>{locale === 'zh' ? '先验权威版本' : 'Authority version first'}</span></div>
        <div><b>{locale === 'zh' ? '缓存命中' : 'Cache hit'}</b><span>{locale === 'zh' ? `${pendingReceipts} 项增量待校准` : `${pendingReceipts} deltas pending`}</span></div>
        <div><b>{locale === 'zh' ? '缓存缺失' : 'Cache miss'}</b><span>{locale === 'zh' ? '游标 / 视口分批' : 'Cursor / viewport batches'}</span></div>
      </div>
    </>
  );
}
