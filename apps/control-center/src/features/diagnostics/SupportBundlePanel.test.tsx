// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportBundlePanel } from './SupportBundlePanel';
import { ApiCommandError, ApiCommandOutcomeUnknown, ApiRequestTimeout } from '../../api/transport';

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
    try {
      await act(async () => root.unmount());
    } finally {
      container.remove();
      vi.useRealTimers();
    }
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
    expect(input.disabled).toBe(false);
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Preview support bundle')).toBe(true);
  });

  it('lets the user discard a preview and edit the destination without consuming it', async () => {
    previewSupportBundle.mockResolvedValue({
      schema: 'SUPPORT_BUNDLE_PREVIEW_V1',
      previewId: 'b'.repeat(43),
      expiresAtMs: Date.now() + 60_000,
      categories: ['BUILD'],
      counts: { checks: 1, findings: 0, events: 0 },
      estimatedBytes: 100,
      maximumBytes: 4 * 1024 * 1024,
    });
    await act(async () => root.render(<SupportBundlePanel locale="en" />));
    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '/tmp/first.json');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    const change = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Change destination / preview again')!;
    await act(async () => change.click());

    expect(input.disabled).toBe(false);
    expect(createSupportBundle).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('1 checks');
  });

  it('expires the visible preview locally and exposes a new preview action', async () => {
    vi.useFakeTimers();
    previewSupportBundle.mockResolvedValue({
      schema: 'SUPPORT_BUNDLE_PREVIEW_V1',
      previewId: 'c'.repeat(43),
      expiresAtMs: Date.now() + 1_000,
      categories: ['BUILD'],
      counts: { checks: 1, findings: 0, events: 0 },
      estimatedBytes: 100,
      maximumBytes: 4 * 1024 * 1024,
    });
    await act(async () => root.render(<SupportBundlePanel locale="en" />));
    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '/tmp/expiring.json');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    expect(input.disabled).toBe(true);
    await act(async () => vi.advanceTimersByTime(1_000));
    expect(input.disabled).toBe(false);
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Preview support bundle')).toBe(true);
  });

  it.each([
    [new Error('unknown transport outcome'), true],
    [new ApiCommandOutcomeUnknown('/api/v1/diagnostics/support/create', new Error('response lost')), true],
    [new ApiRequestTimeout('/api/v1/diagnostics/support/create', true), true],
    [new ApiCommandError('SUPPORT_BUNDLE_PREVIEW_INVALID', 409, undefined), false],
  ] as const)('clears the submitted token and presents the actual certainty of %s', async (error, unknown) => {
    previewSupportBundle.mockResolvedValue({
      schema: 'SUPPORT_BUNDLE_PREVIEW_V1',
      previewId: 'd'.repeat(43),
      expiresAtMs: Date.now() + 60_000,
      categories: ['BUILD'],
      counts: { checks: 1, findings: 0, events: 0 },
      estimatedBytes: 100,
      maximumBytes: 4 * 1024 * 1024,
    });
    createSupportBundle.mockRejectedValue(error);
    await act(async () => root.render(<SupportBundlePanel locale="en" />));
    const input = container.querySelector('input') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '/tmp/unknown.json');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await act(async () => {
      (container.querySelector('button') as HTMLButtonElement).click();
      await Promise.resolve();
    });

    expect(createSupportBundle).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('No bundle was created');
    expect(container.textContent).not.toContain('Support bundle created:');
    if (unknown) expect(container.querySelector('[role="alert"]')?.textContent).toContain('creation outcome is unknown');
    else expect(container.querySelector('[role="alert"]')?.textContent).toContain('SUPPORT_BUNDLE_PREVIEW_INVALID');
    expect(input.disabled).toBe(false);
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Preview support bundle')).toBe(true);
  });
});
