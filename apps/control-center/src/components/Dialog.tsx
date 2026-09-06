import { type ReactNode, useEffect, useId, useRef } from 'react';
import styles from './dialog.module.css';

/** Native modal dialogs are the active layer above any enclosing Inspector. */
export function hasOpenDialog(root: ParentNode | null): boolean {
  return root?.querySelector('dialog[open]') !== null;
}

export function Dialog({
  open,
  title,
  closeLabel,
  children,
  onClose,
}: {
  open: boolean;
  title: string;
  closeLabel: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const returnFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const element = dialog.current;
    if (element === null) {
      return;
    }
    if (open && !element.open) {
      returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      element.showModal();
      element.querySelector<HTMLElement>('[data-dialog-initial-focus]')?.focus();
    } else if (!open && element.open) {
      element.close();
      const target = returnFocus.current;
      returnFocus.current = null;
      if (target?.isConnected) {
        requestAnimationFrame(() => target.focus());
      }
    }
  }, [open]);

  useEffect(
    () => () => {
      const target = returnFocus.current;
      if (target?.isConnected) {
        requestAnimationFrame(() => target.focus());
      }
    },
    [],
  );

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div className={styles.surface}>
        <header>
          <h2 id={titleId}>{title}</h2>
          <button type="button" data-dialog-initial-focus aria-label={closeLabel} onClick={onClose}>
            ×
          </button>
        </header>
        <div className={styles.body}>{children}</div>
      </div>
    </dialog>
  );
}
