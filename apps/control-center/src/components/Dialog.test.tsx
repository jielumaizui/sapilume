// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';

describe('Dialog close availability', () => {
  let container: HTMLDivElement;
  let root: Root;
  let showModalDescriptor: PropertyDescriptor | undefined;
  let closeDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    showModalDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
    closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close');
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    if (showModalDescriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal;
    else Object.defineProperty(HTMLDialogElement.prototype, 'showModal', showModalDescriptor);
    if (closeDescriptor === undefined) delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close;
    else Object.defineProperty(HTMLDialogElement.prototype, 'close', closeDescriptor);
  });

  it('makes every close surface unavailable while close is disabled, then restores all of them', async () => {
    const onClose = vi.fn();
    const render = (closeDisabled: boolean) =>
      root.render(
        <Dialog open title="Confirm" closeLabel="Close dialog" closeDisabled={closeDisabled} onClose={onClose}>
          <p>Body</p>
        </Dialog>,
      );

    await act(async () => render(true));
    const dialog = container.querySelector('dialog');
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]');
    if (dialog === null || close === null) throw new Error('missing dialog close surface');
    expect(close.disabled).toBe(true);
    await act(async () => close.click());
    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    await act(async () => dialog.click());
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => render(false));
    expect(close.disabled).toBe(false);
    const body = container.querySelector('p');
    if (body === null) throw new Error('missing dialog body');
    await act(async () => body.click());
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => dialog.dispatchEvent(new Event('cancel', { bubbles: true, cancelable: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => dialog.click());
    expect(onClose).toHaveBeenCalledTimes(2);
    await act(async () => close.click());
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
