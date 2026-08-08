import type { ReactNode } from 'react';
import styles from './page-header.module.css';
import primitives from './primitives.module.css';

export function PageHeader({
  eyebrow,
  title,
  displayTitle,
  description,
  action,
}: {
  eyebrow: string;
  title: string;
  displayTitle?: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <header className={styles.header}>
      <div>
        <p className={primitives.eyebrow}>{eyebrow}</p>
        <h1 aria-label={title}>{displayTitle ?? title}</h1>
        {description === undefined ? null : <p className={styles.description}>{description}</p>}
      </div>
      {action === undefined ? null : <div className={styles.action}>{action}</div>}
    </header>
  );
}
