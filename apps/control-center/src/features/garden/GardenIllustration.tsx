import { useRef } from 'react';
import { Link } from 'react-router';
import { pathForRoute } from '../../app/route-paths';
import { GardenCanvas } from './GardenCanvas';
import type { GardenGrowthKey, GardenNode } from './garden-growth';
import styles from './garden.module.css';

export type { GardenGrowthKey } from './garden-growth';

function Flower({ kind, value }: { kind: GardenGrowthKey; value: number }) {
  return (
    <span className={`${styles.flower} ${styles[`flower_${kind}`]}`} data-flower aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <span>{value > 999 ? '999+' : value}</span>
    </span>
  );
}

export function GardenIllustration({
  locale,
  nodes,
  selected,
  paused,
  attentionCount,
  theme,
  onSelect,
}: {
  locale: 'zh' | 'en';
  nodes: readonly GardenNode[];
  selected: GardenGrowthKey;
  paused: boolean;
  attentionCount: number;
  theme: 'dawn' | 'moon';
  onSelect: (key: GardenGrowthKey) => void;
}) {
  const mapRef = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={mapRef}
      className={`${styles.gardenMap} ${paused ? styles.motionPaused : ''}`}
      aria-label={locale === 'zh' ? '交互式认知花园' : 'Interactive cognition garden'}
    >
      <GardenCanvas mapRef={mapRef} paused={paused} selected={selected} theme={theme} />

      {nodes.map((node) => (
        <button
          className={`${styles.floraNode} ${styles[`node_${node.key}`]} ${selected === node.key ? styles.selected : ''}`}
          key={node.key}
          type="button"
          data-growth={node.key}
          aria-pressed={selected === node.key}
          aria-label={`${node.title}: ${node.value}. ${node.detail}`}
          onClick={() => onSelect(node.key)}
        >
          <Flower kind={node.key} value={node.value} />
          <span className={styles.nodeCopy}>
            <small>{node.step}</small>
            <strong>{node.title}</strong>
            <span>{node.detail}</span>
          </span>
        </button>
      ))}

      <button className={`${styles.pollinatorKey} ${styles.beeKey}`} type="button" onClick={() => onSelect('candidate')}>
        <span className={styles.beeIcon} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        {locale === 'zh' ? '蜜蜂 · Agent / Run' : 'Bee · Agent / Run'}
      </button>
      <button className={`${styles.pollinatorKey} ${styles.butterflyKey}`} type="button" onClick={() => onSelect('influence')}>
        <span className={styles.butterflyIcon} aria-hidden="true">
          <i />
          <i />
        </span>
        {locale === 'zh' ? '蝴蝶 · 获准影响' : 'Butterfly · approved influence'}
      </button>
      <span className={styles.flyingBee} data-css-garden-pollinator aria-hidden="true">
        <span className={styles.beeIcon}>
          <i />
          <i />
          <i />
        </span>
      </span>
      <span className={styles.flyingButterfly} data-css-garden-pollinator aria-hidden="true">
        <span className={styles.butterflyIcon}>
          <i />
          <i />
        </span>
      </span>

      {attentionCount === 0 ? null : (
        <Link className={styles.permissionCreature} to={pathForRoute('dataPrivacy')}>
          <span className={styles.snail} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className={styles.cricket} aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {locale === 'zh' ? `${attentionCount} 项需要确认` : `${attentionCount} ${attentionCount === 1 ? 'item' : 'items'} awaiting review`}
        </Link>
      )}
    </div>
  );
}
