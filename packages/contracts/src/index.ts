export const LOCALES = ['zh', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

export function isLocale(value: unknown): value is Locale {
  return LOCALES.some((locale) => locale === value);
}

export const ONBOARDING_STEPS = ['bookmark', 'language', 'done'] as const;
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export function isOnboardingStep(value: unknown): value is OnboardingStep {
  return ONBOARDING_STEPS.some((step) => step === value);
}

export interface UserPreferences {
  locale: Locale | null;
  onboardingCompleted: boolean;
  onboardingStep: OnboardingStep;
}

export interface ControlCenterSession {
  sessionId: string;
  csrfToken: string;
  preferences: UserPreferences;
  controlCenterAddress: string;
}
