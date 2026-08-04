import { z } from 'zod';

export const LocaleSchema = z.enum(['zh', 'en']);
export type Locale = z.infer<typeof LocaleSchema>;

export const OnboardingStepSchema = z.enum(['bookmark', 'language', 'done']);
export type OnboardingStep = z.infer<typeof OnboardingStepSchema>;

const incompleteUserControlStateSchema = z
  .object({
    userId: z.string().min(1),
    locale: LocaleSchema.nullable(),
    onboardingStep: z.enum(['bookmark', 'language']),
  })
  .strict();

const completedUserControlStateSchema = z
  .object({
    userId: z.string().min(1),
    locale: LocaleSchema,
    onboardingStep: z.literal('done'),
  })
  .strict();

export const UserControlStateSchema = z.discriminatedUnion('onboardingStep', [
  incompleteUserControlStateSchema,
  completedUserControlStateSchema,
]);
export type UserControlState = z.infer<typeof UserControlStateSchema>;

export const UserControlLocaleCommandSchema = z.object({ locale: LocaleSchema }).strict();

export const UserControlEmptyCommandSchema = z.object({}).strict();

export const UserControlCommandResponseSchema = z
  .object({ userControl: UserControlStateSchema })
  .strict();
export type UserControlCommandResponse = z.infer<
  typeof UserControlCommandResponseSchema
>;
