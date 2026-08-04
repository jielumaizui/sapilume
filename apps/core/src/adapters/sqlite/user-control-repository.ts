import { randomUUID } from 'node:crypto';
import {
  isLocale,
  isOnboardingStep,
  type Locale,
  type OnboardingStep,
} from '@sapilume/contracts';
import type { UserControlRepository } from '../../modules/user-control/user-control.js';
import type { SqliteDatabase } from './database.js';

interface UserRow {
  user_id: string;
}

interface PreferencesRow {
  locale: string | null;
  onboarding_completed: number;
  onboarding_step: string;
}

/** SQLite adapter for UserControl; it only touches uc_* tables. */
export class SqliteUserControlRepository implements UserControlRepository {
  constructor(private readonly db: SqliteDatabase) {}

  ensureUser(): string {
    const existing = this.db.get<UserRow>('SELECT user_id FROM uc_users LIMIT 1');
    if (existing) {
      return existing.user_id;
    }
    const userId = randomUUID();
    const now = Date.now();
    this.db.transaction(() => {
      this.db.run('INSERT INTO uc_users (user_id, created_at_ms) VALUES (?, ?)', userId, now);
      this.db.run(
        'INSERT INTO uc_user_preferences (user_id, locale, onboarding_completed, updated_at_ms) VALUES (?, NULL, 0, ?)',
        userId,
        now,
      );
    });
    return userId;
  }

  getPreferences(userId: string): {
    locale: Locale | null;
    onboardingCompleted: boolean;
    onboardingStep: OnboardingStep;
  } {
    const row = this.db.get<PreferencesRow>(
      'SELECT locale, onboarding_completed, onboarding_step FROM uc_user_preferences WHERE user_id = ?',
      userId,
    );
    return {
      locale: isLocale(row?.locale) ? row.locale : null,
      onboardingCompleted: row?.onboarding_completed === 1,
      onboardingStep: isOnboardingStep(row?.onboarding_step) ? row.onboarding_step : 'bookmark',
    };
  }

  setLocale(userId: string, locale: Locale): void {
    this.db.run(
      'UPDATE uc_user_preferences SET locale = ?, updated_at_ms = ? WHERE user_id = ?',
      locale,
      Date.now(),
      userId,
    );
  }

  setOnboardingStep(userId: string, step: OnboardingStep): void {
    this.db.run(
      'UPDATE uc_user_preferences SET onboarding_step = ?, updated_at_ms = ? WHERE user_id = ?',
      step,
      Date.now(),
      userId,
    );
  }

  setOnboardingCompleted(userId: string): void {
    this.db.run(
      `UPDATE uc_user_preferences
       SET onboarding_completed = 1, onboarding_step = 'done', updated_at_ms = ?
       WHERE user_id = ?`,
      Date.now(),
      userId,
    );
  }
}
