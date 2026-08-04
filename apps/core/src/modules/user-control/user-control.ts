import type {
  Locale,
  OnboardingStep,
  UserPreferences,
} from '@sapilume/contracts';

export interface UserControlState {
  userId: string;
  /** Explicitly chosen UI language; null means "follow browser/OS". */
  locale: Locale | null;
  onboardingCompleted: boolean;
  /** Persisted FirstRunOnboarding progress so the flow is resumable. */
  onboardingStep: OnboardingStep;
}

/** UserControl persistence seam; implementations may only mutate uc_* state. */
export interface UserControlRepository {
  ensureUser(): string;
  getPreferences(userId: string): UserPreferences;
  setLocale(userId: string, locale: Locale): void;
  setOnboardingStep(userId: string, step: OnboardingStep): void;
  setOnboardingCompleted(userId: string): void;
}

/**
 * Minimal F0-01 UserControl: the single local user plus the locale and
 * onboarding commands. Projects, Agent registrations and authorization
 * arrive with their own slices (F0-02/F0-03).
 */
export class UserControl {
  constructor(private readonly repository: UserControlRepository) {}

  getState(): UserControlState {
    const userId = this.repository.ensureUser();
    const preferences = this.repository.getPreferences(userId);
    return { userId, ...preferences };
  }

  setLocale(locale: Locale): UserControlState {
    const userId = this.repository.ensureUser();
    this.repository.setLocale(userId, locale);
    return this.getState();
  }

  completeOnboarding(): UserControlState {
    const userId = this.repository.ensureUser();
    this.repository.setOnboardingCompleted(userId);
    return this.getState();
  }

  setOnboardingStep(step: OnboardingStep): UserControlState {
    const userId = this.repository.ensureUser();
    this.repository.setOnboardingStep(userId, step);
    return this.getState();
  }
}
