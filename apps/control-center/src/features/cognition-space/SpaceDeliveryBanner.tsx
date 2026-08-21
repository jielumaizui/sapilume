import type { Locale } from '@sapilume/core/user-control-contract';
import styles from './cognition-space.module.css';

const COPY = {
  sources: {
    zh: ['来源按时间与类型分段，只渲染当前窗口；完整数据仍由 Source owner 保存。', '条当前窗口记录'],
    en: [
      'Sources are segmented by time and type. Only the current window renders; the Source owner keeps the complete record.',
      'records in the current window',
    ],
  },
  workshop: {
    zh: ['操作按状态聚合；工作台一次展开一项操作，不把失败流程同成功流程拼接。', '项当前操作'],
    en: [
      'Operations are grouped by state. The workbench expands one operation at a time and never splices a failed flow into success.',
      'operations in the current window',
    ],
  },
  hive: {
    zh: ['认知只在一个连续蜂巢中按视口装载；该视图是可重建投影，不是 Cognition 真值。', '个当前视口认知'],
    en: [
      'Cognition loads by viewport in one continuous Hive. This view is a rebuildable projection, never Cognition truth.',
      'cognition items in this viewport',
    ],
  },
} as const;

export function SpaceDeliveryBanner({
  kind,
  locale,
  visibleCount,
  readiness,
  backlogCount,
}: {
  kind: keyof typeof COPY;
  locale: Locale;
  visibleCount: number;
  readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';
  backlogCount: number;
}) {
  const [description, unit] = COPY[kind][locale];
  const readinessText =
    locale === 'zh'
      ? { CURRENT: '已就绪', UPDATING: '正在更新', DEGRADED: '部分可用', FAILED: '读取失败' }[readiness]
      : { CURRENT: 'Ready', UPDATING: 'Updating', DEGRADED: 'Partially available', FAILED: 'Read failed' }[readiness];
  return (
    <>
      <div className={styles.deliveryBanner}>
        <span>
          <b>{locale === 'zh' ? '真实能力 · 增量装载' : 'Live capability · incremental delivery'}</b>
          <br />
          {description}
        </span>
        <span className={styles.inspectHint}>
          {visibleCount} {unit}
        </span>
      </div>
      <div className={styles.loadPolicy} aria-label={locale === 'zh' ? '投影就绪状态' : 'Projection readiness'}>
        <div>
          <b>{locale === 'zh' ? '状态' : 'Status'}</b>
          <span>{readinessText}</span>
        </div>
        <div>
          <b>{locale === 'zh' ? '待处理' : 'Backlog'}</b>
          <span>{backlogCount}</span>
        </div>
        <div>
          <b>{locale === 'zh' ? '读取策略' : 'Read policy'}</b>
          <span>{locale === 'zh' ? 'GET 不执行修复写入' : 'GET never performs repair writes'}</span>
        </div>
        <div>
          <b>{locale === 'zh' ? '装载范围' : 'Load scope'}</b>
          <span>{locale === 'zh' ? '游标 / 视口分批' : 'Cursor / viewport batches'}</span>
        </div>
      </div>
    </>
  );
}
