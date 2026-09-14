import { chromium } from '@playwright/test';

export async function requireSystemChrome(launcher = chromium) {
  let browser;
  try {
    browser = await launcher.launch({ channel: 'chrome', headless: true });
  } catch (cause) {
    throw new Error(
      'SYSTEM_GOOGLE_CHROME_REQUIRED: two zoom acceptance paths launch the Playwright chrome channel; install system Google Chrome before running E2E.',
      { cause },
    );
  } finally {
    await browser?.close();
  }
}

export default async function systemChromeGlobalSetup() {
  await requireSystemChrome();
}
