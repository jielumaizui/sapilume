import type { ReactNode } from 'react';
import styles from './status-badge.module.css';

export type StatusTone = 'healthy' | 'attention' | 'failed' | 'limited' | 'progress' | 'neutral';

export function StatusBadge({ children, tone }: { children: ReactNode; tone: StatusTone }) {
  return (
    <span className={`${styles.badge ?? ''} ${styles[tone] ?? ''}`} data-status-tone={tone}>
      <span className={styles.marker} aria-hidden="true" />
      {children}
    </span>
  );
}
