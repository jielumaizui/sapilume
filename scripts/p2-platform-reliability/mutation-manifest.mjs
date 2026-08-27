import { BUILD_RELIABILITY_MUTATIONS } from '../check-p2-build-reliability-mutations.mjs';
import { WINDOWS_CI_EVIDENCE_MUTATIONS } from '../check-p2-windows-ci-evidence-mutations.mjs';
import { WINDOWS_LAUNCHER_RELIABILITY_MUTATIONS } from '../check-p2-windows-launcher-reliability-mutations.mjs';
import { WINDOWS_PHASE2_MUTATIONS } from '../check-p2-windows-phase2-mutations.mjs';
import { COMPOSITION_PLATFORM_MUTATIONS } from './mutations/composition.mjs';
import { DENOMINATOR_PLATFORM_MUTATIONS } from './mutations/denominator.mjs';
import { FILESYSTEM_PLATFORM_MUTATIONS } from './mutations/filesystem.mjs';
import { RUNTIME_PLATFORM_MUTATIONS } from './mutations/runtime.mjs';
import { WORKFLOW_PLATFORM_MUTATIONS } from './mutations/workflow.mjs';

const local = [
  ...WORKFLOW_PLATFORM_MUTATIONS,
  ...RUNTIME_PLATFORM_MUTATIONS,
  ...FILESYSTEM_PLATFORM_MUTATIONS,
  ...COMPOSITION_PLATFORM_MUTATIONS,
  ...DENOMINATOR_PLATFORM_MUTATIONS,
].sort((left, right) => left.order - right.order);

for (const [index, entry] of local.entries()) {
  if (entry.order !== index + 1) throw new Error(`P2_PLATFORM_RELIABILITY_MUTATION_MANIFEST_INVALID: local order ${entry.order}`);
}

const mutations = [
  ...local.map(({ mutation }) => mutation),
  ...WINDOWS_LAUNCHER_RELIABILITY_MUTATIONS,
  ...WINDOWS_CI_EVIDENCE_MUTATIONS,
  ...BUILD_RELIABILITY_MUTATIONS,
  ...WINDOWS_PHASE2_MUTATIONS,
];
const names = new Set();
for (const mutation of mutations) {
  if (!Array.isArray(mutation) || mutation.length !== 4 || mutation.some((value) => typeof value !== 'string')) {
    throw new Error('P2_PLATFORM_RELIABILITY_MUTATION_MANIFEST_INVALID: every mutation must be one string four-tuple');
  }
  const [name] = mutation;
  if (names.has(name)) throw new Error(`P2_PLATFORM_RELIABILITY_MUTATION_MANIFEST_INVALID: duplicate mutation ${name}`);
  names.add(name);
}

export const PLATFORM_RELIABILITY_MUTATIONS = Object.freeze(mutations.map((mutation) => Object.freeze([...mutation])));
