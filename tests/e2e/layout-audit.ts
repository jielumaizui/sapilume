import { expect, type Locator, type Page } from '@playwright/test';

interface LayoutIssue {
  readonly kind: string;
  readonly target: string;
  readonly detail: string;
}

/**
 * Browser-level geometry audit for a fully rendered route. It intentionally
 * reads the production DOM instead of adding test-only layout markers.
 */
export async function expectLayoutIntegrity(page: Page, label: string): Promise<void> {
  await page.evaluate(() => window.scrollTo(0, 0));
  const issues = await page.evaluate<LayoutIssue[]>(() => {
    const found: LayoutIssue[] = [];
    const tolerance = 1.5;
    const isRendered = (element: Element): element is HTMLElement => {
      if (!(element instanceof HTMLElement)) return false;
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const describe = (element: Element): string => {
      const explicit =
        element.getAttribute('aria-label') ??
        element.getAttribute('aria-labelledby') ??
        element.getAttribute('id');
      const text = element.textContent?.replace(/\s+/g, ' ').trim();
      return (explicit?.trim() || text || element.tagName).slice(0, 120);
    };

    if (document.documentElement.scrollWidth > window.innerWidth + tolerance) {
      found.push({
        kind: 'horizontal-overflow',
        target: 'document',
        detail: `${document.documentElement.scrollWidth}px > ${window.innerWidth}px`,
      });
    }

    const main = document.querySelector<HTMLElement>('main#main-content');
    const workspace = main?.parentElement ?? null;
    const shell = workspace?.parentElement ?? null;
    const sidebar = shell?.querySelector<HTMLElement>(':scope > aside') ?? null;
    const topbar = workspace?.querySelector<HTMLElement>(':scope > header') ?? null;
    if (main !== null && sidebar !== null && workspace !== null && topbar !== null) {
      const mainRect = main.getBoundingClientRect();
      const sidebarRect = sidebar.getBoundingClientRect();
      const workspaceRect = workspace.getBoundingClientRect();
      const topbarRect = topbar.getBoundingClientRect();
      const sidebarIsStackedAboveWorkspace = sidebarRect.bottom <= workspaceRect.top + tolerance;
      if (!sidebarIsStackedAboveWorkspace && sidebarRect.right > workspaceRect.left + tolerance) {
        found.push({ kind: 'landmark-overlap', target: 'sidebar/workspace', detail: 'sidebar crosses workspace' });
      }
      if (topbarRect.bottom > mainRect.top + tolerance) {
        found.push({ kind: 'landmark-overlap', target: 'topbar/main', detail: 'sticky topbar covers main content' });
      }
      if (mainRect.right > window.innerWidth + tolerance) {
        found.push({ kind: 'viewport-overflow', target: 'main', detail: `${mainRect.right}px` });
      }
    }

    const stack = main?.querySelector<HTMLElement>(':scope > [data-page-stack]');
    const stackChildren = Array.from(stack?.children ?? []).filter(isRendered);
    for (let index = 1; index < stackChildren.length; index += 1) {
      const previous = stackChildren[index - 1];
      const current = stackChildren[index];
      if (previous === undefined || current === undefined) continue;
      const previousRect = previous.getBoundingClientRect();
      const currentRect = current.getBoundingClientRect();
      if (previousRect.bottom > currentRect.top + tolerance) {
        found.push({
          kind: 'page-section-overlap',
          target: `${describe(previous)} / ${describe(current)}`,
          detail: `${previousRect.bottom}px > ${currentRect.top}px`,
        });
      }
    }

    const controls = Array.from(
      document.querySelectorAll<HTMLElement>(
        'button, input:not([type="hidden"]), select, textarea, a[href], [role="button"]',
      ),
    ).filter(isRendered);
    for (const control of controls) {
      const associatedLabel = control instanceof HTMLInputElement
        && (control.type === 'checkbox' || control.type === 'radio')
        ? control.closest('label') ?? (control.id === '' ? null : document.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(control.id)}"]`))
        : null;
      const effectiveTarget = associatedLabel !== null && isRendered(associatedLabel)
        ? associatedLabel
        : control;
      const rect = effectiveTarget.getBoundingClientRect();
      if (rect.width + tolerance < 42 || rect.height + tolerance < 42) {
        found.push({
          kind: 'undersized-control',
          target: describe(effectiveTarget),
          detail: `${rect.width.toFixed(1)}x${rect.height.toFixed(1)}`,
        });
      }
    }

    const textLeaves = Array.from(
      document.querySelectorAll<HTMLElement>('h1, h2, h3, p, span, small, strong, button, label, dt, dd, code, a'),
    ).filter(
      (element) =>
        isRendered(element) &&
        element.children.length === 0 &&
        (element.textContent?.trim().length ?? 0) > 0,
    );
    for (const element of textLeaves) {
      const style = getComputedStyle(element);
      let clippedByAncestor = false;
      let ancestor = element.parentElement;
      while (ancestor !== null && ancestor !== document.body) {
        const ancestorStyle = getComputedStyle(ancestor);
        const clipsX = ancestorStyle.overflowX === 'hidden' || ancestorStyle.overflowX === 'clip';
        const clipsY = ancestorStyle.overflowY === 'hidden' || ancestorStyle.overflowY === 'clip';
        if (clipsX || clipsY) {
          const textRect = element.getBoundingClientRect();
          const ancestorRect = ancestor.getBoundingClientRect();
          if (
            (clipsX && (textRect.left < ancestorRect.left - tolerance || textRect.right > ancestorRect.right + tolerance)) ||
            (clipsY && (textRect.top < ancestorRect.top - tolerance || textRect.bottom > ancestorRect.bottom + tolerance))
          ) {
            clippedByAncestor = true;
            break;
          }
        }
        ancestor = ancestor.parentElement;
      }
      const ownHorizontalClip =
        element.scrollWidth > element.clientWidth + tolerance &&
        (style.whiteSpace === 'nowrap' || style.overflowX === 'hidden' || style.overflowX === 'clip');
      const ownVerticalClip =
        element.scrollHeight > element.clientHeight + tolerance &&
        (style.overflowY === 'hidden' || style.overflowY === 'clip');
      if (clippedByAncestor || ownHorizontalClip || ownVerticalClip) {
        found.push({
          kind: 'text-clipping',
          target: describe(element),
          detail: `${element.clientWidth}x${element.clientHeight} / ${element.scrollWidth}x${element.scrollHeight}`,
        });
      }
    }

    return found;
  });

  expect(issues, `${label} layout issues`).toEqual([]);
}

export async function expectFixedGardenHeroLines(page: Page, label: string): Promise<void> {
  const result = await page.locator('[data-garden-hero]').evaluate((hero) => {
    const lines = Array.from(hero.querySelectorAll<HTMLElement>('[data-garden-hero-line]'));
    return {
      lineCount: lines.length,
      lines: lines.map((line) => {
        const range = document.createRange();
        range.selectNodeContents(line);
        return {
          fragments: Array.from(range.getClientRects()).filter(
            (rect) => rect.width > 0 && rect.height > 0,
          ).length,
          overflow: line.scrollWidth - line.clientWidth,
          whiteSpace: getComputedStyle(line).whiteSpace,
        };
      }),
    };
  });
  expect(result.lineCount, `${label} fixed hero slot count`).toBe(2);
  for (const [index, line] of result.lines.entries()) {
    expect(line.fragments, `${label} hero slot ${index + 1} visual lines`).toBe(1);
    expect(line.overflow, `${label} hero slot ${index + 1} overflow`).toBeLessThanOrEqual(1);
    expect(line.whiteSpace, `${label} hero slot ${index + 1} wrapping rule`).toBe('nowrap');
  }
}

async function expectPairMode(
  first: Locator,
  second: Locator,
  stacked: boolean,
  label: string,
): Promise<void> {
  const [firstBox, secondBox] = await Promise.all([first.boundingBox(), second.boundingBox()]);
  expect(firstBox, `${label} first box`).not.toBeNull();
  expect(secondBox, `${label} second box`).not.toBeNull();
  if (firstBox === null || secondBox === null) return;
  if (stacked) {
    expect(Math.abs(firstBox.x - secondBox.x), `${label} stacked x`).toBeLessThanOrEqual(2);
    expect(secondBox.y, `${label} stacked order`).toBeGreaterThan(firstBox.y + 2);
  } else {
    expect(secondBox.x, `${label} column order`).toBeGreaterThan(firstBox.x + 2);
    const verticalOverlap =
      Math.min(firstBox.y + firstBox.height, secondBox.y + secondBox.height) -
      Math.max(firstBox.y, secondBox.y);
    expect(verticalOverlap, `${label} column overlap`).toBeGreaterThan(2);
  }
}

export async function expectResponsiveColumns(
  page: Page,
  route: '/' | '/agents' | '/data-privacy' | '/settings' | '/system',
  stacked: boolean,
): Promise<void> {
  if (route === '/') {
    const hero = page.locator('main h1').locator('xpath=ancestor::section[1]');
    await expectPairMode(
      hero.locator('h1').locator('..'),
      hero.locator('[data-garden-hero-metrics]'),
      stacked,
      'Garden hero',
    );
    return;
  }
  if (route === '/agents') {
    await expectPairMode(
      page.locator('section[aria-labelledby^="expected-"]').first(),
      page.locator('section[aria-labelledby^="observed-"]').first(),
      stacked,
      'Agent connection',
    );
    return;
  }
  if (route === '/data-privacy') {
    const cards = page.locator('section[aria-labelledby="data-uses-heading"] li');
    await expectPairMode(cards.nth(0), cards.nth(1), stacked, 'Data uses');
    return;
  }
  if (route === '/settings') {
    const cards = page.locator('section[aria-labelledby="appearance-heading"] label');
    await expectPairMode(cards.nth(0), cards.nth(1), stacked, 'Appearance preferences');
    return;
  }
  const cards = page.locator('section[aria-labelledby="diagnostics-heading"] article');
  await expectPairMode(cards.nth(0), cards.nth(1), stacked, 'Diagnostics');
}

export async function expectInspectorGeometry(page: Page, label: string): Promise<void> {
  const dialog = page.getByRole('dialog');
  // Geometry is asserted at the animation's real completion boundary, not after
  // a guessed timeout. The entering transform intentionally moves the panel.
  await dialog.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .filter((animation) => animation.playState !== 'finished')
        .map((animation) => animation.finished),
    );
  });
  const [box, viewport] = await Promise.all([
    dialog.boundingBox(),
    page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
  ]);
  expect(box, `${label} Inspector box`).not.toBeNull();
  if (box === null) return;
  expect(box.width, `${label} Inspector max width`).toBeLessThanOrEqual(521);
  expect(Math.abs(box.x + box.width - viewport.width), `${label} Inspector right edge`).toBeLessThanOrEqual(1.5);
  expect(Math.abs(box.height - viewport.height), `${label} Inspector full height`).toBeLessThanOrEqual(1.5);
}
