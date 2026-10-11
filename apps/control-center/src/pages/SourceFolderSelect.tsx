import { type KeyboardEvent, type RefObject, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Dialog } from '../components/Dialog';
import { VirtualWindow, virtualNavigationIndex } from '../components/VirtualWindow';
import space from '../features/cognition-space/cognition-space.module.css';
import styles from './source-folder-select.module.css';
import { type SourceFolderOption, sourceFolderOptionLabel } from './source-folder-state';

// The native control stays small; larger trees use the existing bounded list and modal owners.
const nativeOptionLimit = 1_000;

export function SourceFolderSelect({
  options,
  value,
  label,
  emptyLabel,
  locale,
  onChange,
  controlRef,
  resetKey,
}: {
  options: readonly SourceFolderOption[];
  value: string;
  label: string;
  emptyLabel: string;
  locale: string;
  onChange: (value: string) => void;
  controlRef?: RefObject<HTMLSelectElement | HTMLButtonElement | null>;
  resetKey: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const previousControl = useRef<HTMLSelectElement | HTMLButtonElement | null>(null);
  const restoreFocus = useRef(false);
  const attachControl = useCallback(
    (element: HTMLSelectElement | HTMLButtonElement | null) => {
      if (element === null) restoreFocus.current = previousControl.current === document.activeElement;
      previousControl.current = element;
      if (controlRef !== undefined) controlRef.current = element;
      if (element !== null && restoreFocus.current) {
        restoreFocus.current = false;
        element.focus();
      }
    },
    [controlRef],
  );
  useLayoutEffect(() => {
    void resetKey;
    setOpen(false);
    setQuery('');
  }, [resetKey]);
  const selectedIndex = options.findIndex(({ folder }) => folder.folderId === value);
  const selected = options[selectedIndex];
  const selectedLabel = selected === undefined ? emptyLabel : sourceFolderOptionLabel(selected.folder, selected.depth, locale);
  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase(locale);
    return needle.length === 0 ? options : options.filter(({ folder }) => folder.displayName.toLocaleLowerCase(locale).includes(needle));
  }, [options, query, locale]);
  const choose = (next: string) => {
    onChange(next);
    setOpen(false);
  };
  const navigate = (event: KeyboardEvent<HTMLSelectElement | HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const next = virtualNavigationIndex(event.key, selectedIndex + 1, options.length + 1, 10);
    if (next === null) return;
    event.preventDefault();
    onChange(next === 0 ? '' : options[next - 1]!.folder.folderId);
  };
  if (options.length <= nativeOptionLimit) {
    return (
      <label>
        <span className={space.muted}>{label}</span>
        <select value={value} ref={attachControl} onKeyDown={navigate} onChange={(event) => onChange(event.target.value)}>
          <option value="">{emptyLabel}</option>
          {options.map(({ folder, depth }) => (
            <option key={folder.folderId} value={folder.folderId}>
              {sourceFolderOptionLabel(folder, depth, locale)}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <div className={styles.field}>
      <span id={id} className={space.muted}>
        {label}
      </span>
      <button
        type="button"
        className={styles.choice}
        aria-labelledby={id}
        aria-describedby={`${id}-value`}
        aria-haspopup="dialog"
        aria-expanded={open}
        ref={attachControl}
        onClick={() => {
          setQuery('');
          setOpen(true);
        }}
        onKeyDown={navigate}
      >
        <span id={`${id}-value`} title={selectedLabel}>
          {selectedLabel}
        </span>
      </button>
      <Dialog open={open} title={label} closeLabel={locale === 'zh' ? '关闭文件夹选择' : 'Close folder selection'} onClose={() => setOpen(false)}>
        {open ? (
          <>
            <label className={styles.field}>
              <span>{locale === 'zh' ? '搜索文件夹' : 'Search folders'}</span>
              <input value={query} onChange={(event) => setQuery(event.target.value)} />
            </label>
            <button type="button" onClick={() => choose('')}>
              {emptyLabel}
            </button>
            <p role="status">{locale === 'zh' ? `${filtered.length} 个文件夹` : `${filtered.length} folders`}</p>
            <VirtualWindow
              key={query}
              items={filtered}
              rowHeight={70}
              viewportHeight={350}
              ariaLabel={label}
              itemKey={({ folder }) => folder.folderId}
              renderRow={({ folder, depth }, _index, focus) => (
                <button
                  {...focus}
                  type="button"
                  className={`${space.listButton} ${styles.choice}`}
                  aria-pressed={value === folder.folderId}
                  title={sourceFolderOptionLabel(folder, depth, locale)}
                  onClick={() => choose(folder.folderId)}
                >
                  {sourceFolderOptionLabel(folder, depth, locale)}
                </button>
              )}
            />
          </>
        ) : null}
      </Dialog>
    </div>
  );
}
