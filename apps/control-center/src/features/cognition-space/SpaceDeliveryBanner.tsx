import type { Locale } from '@sapilume/core/user-control-contract';
import styles from './cognition-space.module.css';

const COPY = {
  sources: {
    zh: ['按时间与类型浏览来源，更多记录会随浏览分批装载。', '条当前窗口记录'],
    en: ['Browse sources by time and type. More records load in batches as you browse.', 'records in the current window'],
  },
  workshop: {
    zh: ['操作按状态聚合；工作台一次展开一项操作，不把失败流程同成功流程拼接。', '项当前操作'],
    en: [
      'Operations are grouped by state. The workbench expands one operation at a time and never splices a failed flow into success.',
      'operations in the current window',
    ],
  },
  hive: {
    zh: ['在连续蜂巢中浏览当前认知；移动视图可查看其他区域。', '个当前视口认知'],
    en: ['Browse current cognition in one continuous Hive. Move the view to explore other areas.', 'cognition items in this viewport'],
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
          <b>{locale === 'zh' ? '浏览与更新' : 'Browsing and updates'}</b>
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
          <span>{locale === 'zh' ? '浏览不会更改已保存的内容' : 'Browsing does not change saved content'}</span>
        </div>
        <div>
          <b>{locale === 'zh' ? '装载范围' : 'Load scope'}</b>
          <span>{locale === 'zh' ? '随浏览分批装载' : 'Loads in batches as you browse'}</span>
        </div>
      </div>
    </>
  );
}
