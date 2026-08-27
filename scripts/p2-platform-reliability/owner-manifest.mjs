import { checkPlatformCompositionContract } from './composition-contract.mjs';
import { checkPlatformDenominatorContract } from './denominator-contract.mjs';
import { checkPlatformFilesystemContract } from './filesystem-contract.mjs';
import { checkPlatformRuntimeContract } from './runtime-contract.mjs';
import { checkPlatformWorkflowContract } from './workflow-contract.mjs';

export const PLATFORM_RELIABILITY_OWNER_SEQUENCE = 'workflow,runtime,filesystem,composition,denominator';

export const PLATFORM_RELIABILITY_OWNERS = Object.freeze([
  Object.freeze({ id: 'workflow', check: checkPlatformWorkflowContract }),
  Object.freeze({ id: 'runtime', check: checkPlatformRuntimeContract }),
  Object.freeze({ id: 'filesystem', check: checkPlatformFilesystemContract }),
  Object.freeze({ id: 'composition', check: checkPlatformCompositionContract }),
  Object.freeze({ id: 'denominator', check: checkPlatformDenominatorContract }),
]);
