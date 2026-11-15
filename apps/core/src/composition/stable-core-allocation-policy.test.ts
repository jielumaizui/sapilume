import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  allocationReexecutionEnvironment,
  CORE_ALLOCATION_POLICY_BYTES,
  CORE_ALLOCATION_POLICY_PATH,
  coreAllocationPolicy,
  finishAllocationReexecution,
} from './stable-core-allocation-policy.js';

describe('generation-scoped allocator policy', () => {
  const file = {
    path: CORE_ALLOCATION_POLICY_PATH,
    bytes: Buffer.byteLength(CORE_ALLOCATION_POLICY_BYTES),
    sha256: createHash('sha256').update(CORE_ALLOCATION_POLICY_BYTES).digest('hex'),
    modeClass: 'REGULAR_0644' as const,
  };
  it('accepts only the exact authenticated macOS policy and leaves historical inventories inherited', () => {
    expect(coreAllocationPolicy([], 'darwin')).toBe('INHERITED');
    expect(coreAllocationPolicy([file], 'darwin')).toBe('MACOS_NANO_SPACE_V1');
    expect(() => coreAllocationPolicy([file], 'win32')).toThrow('POLICY_INVALID');
    expect(() => coreAllocationPolicy([{ ...file, sha256: '0'.repeat(64) }], 'darwin')).toThrow('POLICY_INVALID');
    expect(() => coreAllocationPolicy([{ ...file, modeClass: 'EXECUTABLE_0755' }], 'darwin')).toThrow('POLICY_INVALID');
  });
  it.each([{}, { MallocNanoZone: '0', MallocSpaceEfficient: '0' }, { MallocNanoZone: '', MallocSpaceEfficient: 'custom' }])(
    'restores the exact inherited values when the selected pair changes',
    (before) => {
      const env = { ...before, PATH: '/synthetic' };
      const target = allocationReexecutionEnvironment('MACOS_NANO_SPACE_V1', env, 100)!;
      expect(target).toMatchObject({ MallocNanoZone: '1', MallocSpaceEfficient: '1', PATH: '/synthetic' });
      expect(allocationReexecutionEnvironment('MACOS_NANO_SPACE_V1', target, 100)).toBeUndefined();
      expect(allocationReexecutionEnvironment('INHERITED', target, 100)).toEqual(env);
      expect(env).toEqual({ ...before, PATH: '/synthetic' });
    },
  );
  it('does not propagate the same-PID handoff to child processes', () => {
    const target = allocationReexecutionEnvironment('MACOS_NANO_SPACE_V1', {}, 100)!;
    finishAllocationReexecution(target);
    expect(target).toEqual({ MallocNanoZone: '1', MallocSpaceEfficient: '1' });
  });
  it('rejects foreign PID, malformed preimage and unsuccessful exec without looping', () => {
    const target = allocationReexecutionEnvironment('MACOS_NANO_SPACE_V1', {}, 100)!;
    expect(() => allocationReexecutionEnvironment('MACOS_NANO_SPACE_V1', target, 101)).toThrow('POLICY_INVALID');
    expect(() => allocationReexecutionEnvironment('MACOS_NANO_SPACE_V1', { ...target, MallocNanoZone: '0' }, 100)).toThrow('POLICY_INVALID');
    expect(() => allocationReexecutionEnvironment('INHERITED', { SAPILUME_ALLOCATION_REEXEC: '{}' }, 100)).toThrow('POLICY_INVALID');
    expect(() => allocationReexecutionEnvironment('INHERITED', { SAPILUME_ALLOCATION_REEXEC: '{' }, 100)).toThrow('POLICY_INVALID');
  });
});
