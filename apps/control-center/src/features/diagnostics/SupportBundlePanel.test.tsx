// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportBundlePanel } from './SupportBundlePanel';

const { previewSupportBundle, createSupportBundle } = vi.hoisted(() => ({
  previewSupportBundle: vi.fn(),
  createSupportBundle: vi.fn(),
}));
vi.mock('../../api/diagnostics-client', () => ({
  diagnosticsClient: { previewSupportBundle, createSupportBundle },
}));

describe('SupportBundlePanel', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    previewSupportBundle.mockReset();
    createSupportBundle.mockReset();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('requires a visible preview before it can create the local file', async () => {
    previewSupportBundle.mockResolvedValue({
      schema: 'SUPPORT_BUNDLE_PREVIEW_V1',
      previewId: 'a'.repeat(43),
      expiresAtMs: Date.now() + 60_000,
      categories: ['BUILD', 'SUMMARY', 'CHECKS', 'FINDINGS', 'CONTENT_FREE_EVENTS'],
      counts: { checks: 3, findings: 1, events: 2 },
      estimatedBytes: 1024,
      maximumBytes: 4 * 1024 * 1024,
    });
    createSupportBundle.mockResolvedValue({
      path: '/managed/support.json',
      bytes: 500,
      preview: await previewSupportBundle(),
    });
    previewSupportBundle.mockClear();
    await act(async () => root.render(<SupportBundlePanel locale="en" />));
    expect(createSupportBundle).not.toHaveBeenCalled();
    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '/tmp/support.json');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('BUILD · SUMMARY · CHECKS');
    await act(async () => {
      (container.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(createSupportBundle).toHaveBeenCalledTimes(1);
    expect(createSupportBundle).toHaveBeenCalledWith('a'.repeat(43), '/tmp/support.json');
    expect(container.textContent).toContain('/managed/support.json');
  });
});
