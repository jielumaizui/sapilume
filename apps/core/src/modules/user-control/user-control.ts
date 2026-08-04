import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';

export type Locale = 'zh' | 'en';

export const LOCALES: readonly Locale[] = ['zh', 'en'];

export function isLocale(value: unknown): value is Locale {
  return value === 'zh' || value === 'en';
}

export type OnboardingStep = 'bookmark' | 'language' | 'done';

export function isOnboardingStep(value: unknown): value is OnboardingStep {
  return value === 'bookmark' || value === 'language' || value === 'done';
}

export interface UserControlState {
  userId: string;
  /** Explicitly chosen UI language; null means "follow browser/OS". */
  locale: Locale | null;
  onboardingCompleted: boolean;
  /** Persisted FirstRunOnboarding progress so the flow is resumable. */
  onboardingStep: OnboardingStep;
}

interface UserRow {
  user_id: string;
}

interface PreferencesRow {
  locale: string | null;
  onboarding_completed: number;
  onboarding_step: string;
}

/** UserControl persistence; only ever touches uc_* tables. */
export class UserControlRepository {
  constructor(private readonly db: SqliteDatabase) {}

  ensureUser(): string {
    const existing = this.db.prepare('SELECT user_id FROM uc_users LIMIT 1').get() as
      | UserRow
      | undefined;
    if (existing) {
      return existing.user_id;
    }
    const userId = randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare('INSERT INTO uc_users (user_id, created_at_ms) VALUES (?, ?)').run(userId, now);
      this.db
        .prepare(
          'INSERT INTO uc_user_preferences (user_id, locale, onboarding_completed, updated_at_ms) VALUES (?, NULL, 0, ?)',
        )
        .run(userId, now);
    })();
    return userId;
  }

  getPreferences(userId: string): {
    locale: Locale | null;
    onboardingCompleted: boolean;
    onboardingStep: OnboardingStep;
  } {
    const row = this.db
      .prepare(
        'SELECT locale, onboarding_completed, onboarding_step FROM uc_user_preferences WHERE user_id = ?',
      )
      .get(userId) as PreferencesRow | undefined;
    return {
      locale: isLocale(row?.locale) ? row.locale : null,
      onboardingCompleted: row?.onboarding_completed === 1,
      onboardingStep: isOnboardingStep(row?.onboarding_step) ? row.onboarding_step : 'bookmark',
    };
  }

  setLocale(userId: string, locale: Locale): void {
    this.db
      .prepare('UPDATE uc_user_preferences SET locale = ?, updated_at_ms = ? WHERE user_id = ?')
      .run(locale, Date.now(), userId);
  }

  setOnboardingStep(userId: string, step: OnboardingStep): void {
    this.db
      .prepare(
        'UPDATE uc_user_preferences SET onboarding_step = ?, updated_at_ms = ? WHERE user_id = ?',
      )
      .run(step, Date.now(), userId);
  }

  setOnboardingCompleted(userId: string): void {
    this.db
      .prepare(
        `UPDATE uc_user_preferences
         SET onboarding_completed = 1, onboarding_step = 'done', updated_at_ms = ?
         WHERE user_id = ?`,
      )
      .run(Date.now(), userId);
  }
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
