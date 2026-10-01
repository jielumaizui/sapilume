import { z } from 'zod';

const Pointer = z
  .string()
  .max(256)
  .refine((value) => value === '' || /^\/(?:[^~/]|~[01])*(?:\/(?:[^~/]|~[01])*)*$/u.test(value));
const Label = z.string().min(1).max(120);
const Field = z.object({ label: Label, path: Pointer }).strict();
export const ResultViewSpecSchema = z
  .object({
    components: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('card'), title: Label, fields: z.array(Field).min(1).max(12) }).strict(),
          z.object({ kind: z.literal('table'), title: Label, path: Pointer, columns: z.array(Field).min(1).max(12) }).strict(),
          z.object({ kind: z.literal('evidence'), title: Label, path: Pointer }).strict(),
          z.object({ kind: z.literal('timeline'), title: Label, path: Pointer, timePath: Pointer, textPath: Pointer }).strict(),
          z.object({ kind: z.literal('question'), title: Label, path: Pointer }).strict(),
        ]),
      )
      .min(1)
      .max(12),
  })
  .strict();
export type ResultViewSpec = z.infer<typeof ResultViewSpecSchema>;

export function resultValueAtPointer(value: unknown, pointer: string): unknown {
  let current = value;
  const keys =
    pointer === ''
      ? []
      : pointer
          .slice(1)
          .split('/')
          .map((key) => key.replace(/~1/gu, '/').replace(/~0/gu, '~'));
  for (const key of keys) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}
export function resultViewEvidenceValid(value: unknown, view: ResultViewSpec, evidenceCount: number): boolean {
  const aliases = new Set(Array.from({ length: evidenceCount }, (_, index) => `e${index}`));
  return view.components.every((component) => {
    if (component.kind !== 'evidence') return true;
    const selected = resultValueAtPointer(value, component.path);
    return Array.isArray(selected) && selected.every((alias) => typeof alias === 'string' && aliases.has(alias));
  });
}
