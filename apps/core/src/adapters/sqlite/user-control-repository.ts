import { randomUUID } from 'node:crypto';
import {
  UserControlStateSchema,
  type Locale,
  type OnboardingStep,
} from '../../modules/user-control/user-control-contract.js';
import {
  UserControlStateCorrupt,
  type UserControlRepository,
  type UserControlState,
} from '../../modules/user-control/user-control.js';
import type { SqliteDatabase } from './database.js';

interface UserRow {
  user_id: string;
  locale: string | null;
  onboarding_step: string;
}

/** SQLite adapter for UserControl; it only touches uc_* tables. */
export class SqliteUserControlRepository implements UserControlRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getOrCreate(): UserControlState {
    const existing = this.db.all<UserRow>(
      'SELECT user_id, locale, onboarding_step FROM uc_users',
    );
    if (existing.length > 1) {
      throw new UserControlStateCorrupt();
    }
    if (existing[0]) {
      return this.toState(existing[0]);
    }
    const userId = randomUUID();
    const now = Date.now();
    this.db.run(
      `INSERT INTO uc_users
         (user_id, locale, onboarding_step, created_at_ms, updated_at_ms)
       VALUES (?, NULL, 'bookmark', ?, ?)`,
      userId,
      now,
      now,
    );
    const created = this.db.get<UserRow>(
      'SELECT user_id, locale, onboarding_step FROM uc_users WHERE user_id = ?',
      userId,
    );
    return this.toState(created);
  }

  chooseLocale(userId: string, locale: Locale): boolean {
    const result = this.db.run(
      'UPDATE uc_users SET locale = ?, updated_at_ms = ? WHERE user_id = ?',
      locale,
      Date.now(),
      userId,
    );
    return result.changes === 1;
  }

  transitionOnboarding(
    userId: string,
    expectedStep: OnboardingStep,
    nextStep: OnboardingStep,
  ): boolean {
    const result = this.db.run(
      `UPDATE uc_users
       SET onboarding_step = ?, updated_at_ms = ?
       WHERE user_id = ? AND onboarding_step = ?`,
      nextStep,
      Date.now(),
      userId,
      expectedStep,
    );
    return result.changes === 1;
  }

  completeOnboarding(userId: string, locale: Locale): boolean {
    const result = this.db.run(
      `UPDATE uc_users
       SET locale = ?, onboarding_step = 'done', updated_at_ms = ?
       WHERE user_id = ? AND onboarding_step = 'language'`,
      locale,
      Date.now(),
      userId,
    );
    return result.changes === 1;
  }

  private toState(row: UserRow | undefined): UserControlState {
    if (!row) {
      throw new UserControlStateCorrupt();
    }
    const parsed = UserControlStateSchema.safeParse({
      userId: row.user_id,
      locale: row.locale,
      onboardingStep: row.onboarding_step,
    });
    if (!parsed.success) {
      throw new UserControlStateCorrupt();
    }
    return parsed.data;
  }
}
