import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { HelpPanel } from './HelpPanel';

it('keeps the Windows reset boundary explicit in both bundled languages', () => {
  for (const [locale, unavailable, unsupported] of [
    ['en', 'Full reset is unavailable', 'Windows ARM64 is unsupported'],
    ['zh', '完整重置不可用', 'Windows ARM64 不受支持'],
  ] as const) {
    const windows = renderToStaticMarkup(<HelpPanel locale={locale} platform="win32" />);
    expect(windows).toContain(unavailable);
    expect(windows).toContain(unsupported);
    expect(windows).toContain(locale === 'zh' ? '空目标便携恢复' : 'portable restore into an empty target');
    const macos = renderToStaticMarkup(<HelpPanel locale={locale} platform="darwin" />);
    expect(macos).not.toContain(unavailable);
  }
});
