import type { Locale } from '@sapilume/core/user-control-contract';

export type { Locale } from '@sapilume/core/user-control-contract';

/**
 * Single bilingual string registry. The UI never hardcodes user-facing text;
 * every key must carry both languages (parity is covered by a unit test).
 * Reason-code and status translations join this registry in later slices.
 */
export const STRINGS = {
  appName: { zh: 'Sapilume 总控中心', en: 'Sapilume Control Center' },
  loading: { zh: '正在连接本机服务…', en: 'Connecting to the local service…' },
  loadFailed: {
    zh: '无法连接 Sapilume 本机服务。请确认 core 已启动后刷新。',
    en: 'Cannot reach the Sapilume local service. Make sure core is running, then reload.',
  },
  commandFailed: {
    zh: '操作未保存，请重试。界面仍显示上一次已确认的状态。',
    en: 'The change was not saved. Try again; the screen still shows the last confirmed state.',
  },
  onboardingWelcomeTitle: { zh: '欢迎使用 Sapilume', en: 'Welcome to Sapilume' },
  bookmarkSuggestionZh: {
    zh: '建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。',
    en: '建议将此 Sapilume 本机地址添加到浏览器收藏夹，便于以后打开总控中心。',
  },
  bookmarkSuggestionEn: {
    zh: 'We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.',
    en: 'We recommend bookmarking this local Sapilume address so you can reopen the Control Center easily.',
  },
  bookmarkContinue: { zh: '我知道了，继续', en: 'Got it, continue' },
  chooseLanguageTitle: { zh: '选择界面语言', en: 'Choose your language' },
  chooseLanguageHint: {
    zh: '界面语言可随时切换，不影响对话与认知内容的语言。',
    en: 'You can switch anytime; this never changes the language of your conversations or cognition.',
  },
  finishOnboarding: { zh: '完成，进入总控中心', en: 'Finish and open the Control Center' },
  languageLabel: { zh: '语言', en: 'Language' },
  homeStatusTitle: { zh: '系统状态', en: 'System status' },
  statusHealthy: { zh: '正常', en: 'Healthy' },
  homeAddressTitle: { zh: '本机地址', en: 'Local address' },
  homeAddressHint: {
    zh: '此地址跨重启保持稳定，可以安全收藏；地址本身不含任何秘密。',
    en: 'This address stays stable across restarts and is safe to bookmark; it carries no secrets.',
  },
  homeOnboardingRerun: { zh: '重新运行首次引导', en: 'Run first-time setup again' },
} as const;

export type StringKey = keyof typeof STRINGS;

export function translate(key: StringKey, locale: Locale): string {
  return STRINGS[key][locale];
}

export function detectInitialLocale(): Locale {
  return typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en';
}
