import { describe, expect, it } from 'vitest';
import { ControlCenterSessionSchema } from './control-center-contract.js';

describe('Control Center runtime contract', () => {
  it('composes the UserControl state schema without redeclaring a projection', () => {
    expect(
      ControlCenterSessionSchema.safeParse({
        sessionId: 'session-1',
        csrfToken: 'csrf-1',
        userControl: {
          userId: 'user-1',
          locale: 'en',
          onboardingStep: 'done',
        },
        controlCenterAddress: 'http://sapilume-test.localhost:23117/',
      }).success,
    ).toBe(true);
  });

  it('rejects a malformed session instead of trusting a TypeScript assertion', () => {
    const result = ControlCenterSessionSchema.safeParse({
      sessionId: 'session-1',
      csrfToken: 'csrf-1',
      userControl: {
        userId: 'user-1',
        locale: 'en',
        onboardingStep: 'done',
        onboardingCompleted: true,
      },
      controlCenterAddress: 'http://sapilume-test.localhost:23117/',
    });

    expect(result.success).toBe(false);
  });
});
