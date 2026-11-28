import { z } from 'zod';
import type { CodexCliRunner } from './codex-cli-process.js';

export const CodexRegistrationInstanceSchema = z.string().regex(/^(?:(?:git:[0-9a-f-]{36}:)?[0-9]+\/[0-9]+\/[0-9]+|[0-9a-f-]{36})$/u);
const ResultSchema = z
  .object({
    operation_key: z.string().uuid(),
    expected_instance: CodexRegistrationInstanceSchema,
    target: z.string().optional(),
    marketplace_name: z.string().optional(),
    status: z.enum(['PENDING', 'PURGING', 'APPLIED']).optional(),
  })
  .nullable();

/** Runs Codex's native contract for one exact plugin or marketplace registration. */
export class CodexNativeRetirement {
  private readonly prefix: string[];

  constructor(
    private readonly runner: CodexCliRunner,
    private readonly codexHome: string,
    private readonly kind: 'plugin' | 'marketplace',
    private readonly name: string,
  ) {
    this.prefix = kind === 'plugin' ? ['plugin'] : ['plugin', 'marketplace'];
  }

  private run(...args: string[]): Promise<string> {
    return this.runner.run([...this.prefix, ...args], this.codexHome);
  }

  async supported(): Promise<boolean> {
    const help = await this.run('--help');
    return /^\s+registration\s/mu.test(help) && /^\s+remove-result\s/mu.test(help);
  }

  async instance(): Promise<string | null> {
    return CodexRegistrationInstanceSchema.nullable().parse(JSON.parse(await this.run('registration', this.name)));
  }

  async retire(instance: string, operationKey: string): Promise<void> {
    const result = async () => {
      const row = ResultSchema.parse(JSON.parse(await this.run('remove-result', operationKey)));
      if (row === null) return null;
      if (
        row.operation_key !== operationKey ||
        row.expected_instance !== instance ||
        (row.status === undefined ? this.kind !== 'marketplace' || row.marketplace_name !== this.name : row.target !== `${this.kind}:${this.name}`)
      ) {
        throw new Error('Codex native removal result differs from the reset intent');
      }
      return row.status ?? 'APPLIED';
    };
    if ((await result()) !== 'APPLIED') {
      await this.run('remove', this.name, '--expected-instance', instance, '--operation-key', operationKey, '--json');
      if ((await result()) !== 'APPLIED') throw new Error('Codex native removal has no completed result');
    }
    if ((await this.instance()) !== null) throw new Error('Codex native registration reappeared after reset removal');
  }
}
