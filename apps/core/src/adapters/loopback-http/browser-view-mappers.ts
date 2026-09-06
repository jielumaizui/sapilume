import type { DataLifecycle } from '../../modules/data-lifecycle/data-lifecycle.js';
import type { DataUseGrant } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataUseGrantView, DataUseOverview } from './contracts/data-lifecycle.js';

/** Browser views never carry the single local user id. */
export function dataUseGrantView(grant: DataUseGrant): DataUseGrantView {
  const { userId: _userId, ...view } = grant;
  return view;
}

export function dataUseOverviews(dataLifecycle: DataLifecycle): DataUseOverview[] {
  return dataLifecycle.listUseOverviews().map((overview) => ({
    useKind: overview.useKind,
    generation: overview.generation,
    grants: overview.grants.map(dataUseGrantView),
  }));
}
