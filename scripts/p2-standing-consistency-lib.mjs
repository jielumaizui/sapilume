export const CURRENT_P2_SLICE = 'P2_02A_AUDIT_REMEDIATION_COMPLETE';
export const CURRENT_NEXT_SLICE = 'NEXT_SLICE_NOT_STARTED';
export const CURRENT_SCHEMA_RANGE = 'SAPILUME_GLOBAL_V1_0001_TO_0014';
export const CURRENT_CONNECTOR = 'CONNECTOR_V13';
export const CURRENT_STANDING =
  `${CURRENT_P2_SLICE} / ${CURRENT_NEXT_SLICE} / ${CURRENT_SCHEMA_RANGE} / ${CURRENT_CONNECTOR}`;
export const SUPERSEDED_MARKER = 'CURRENT_STANDING_SUPERSEDES_THIS_POINT_IN_TIME_SECTION';

const POINT_IN_TIME = /<!-- SAPILUME_POINT_IN_TIME_BEGIN -->[\s\S]*?<!-- SAPILUME_POINT_IN_TIME_END -->/gu;

function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

export function validateP2Standing(snapshot) {
  const errors = [];
  const manifest = snapshot.manifest.status;
  const expectedMigration = 'SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_0014_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY';

  addError(errors, manifest.current_slice === CURRENT_P2_SLICE, 'manifest current_slice is stale');
  addError(errors, manifest.next_slice === CURRENT_NEXT_SLICE, 'manifest next_slice is stale');
  addError(errors, manifest.migration === expectedMigration, 'manifest migration range is stale');
  addError(errors, manifest.connector_contract === CURRENT_CONNECTOR, 'manifest connector contract is stale');
  addError(
    errors,
    snapshot.productHead.startsWith(manifest.current_product_head),
    'manifest current_product_head does not match the product repository',
  );
  addError(
    errors,
    snapshot.migrationIds.join(',') === Array.from({ length: 14 }, (_, index) => index + 1).join(','),
    'active migrations are not the consecutive 0001-0014 range',
  );
  addError(errors, snapshot.connectorVersion === 13, 'canonical connector contract is not v13');

  for (const [name, text] of Object.entries(snapshot.currentDocuments)) {
    addError(errors, text.includes(CURRENT_STANDING), `${name} does not project the canonical standing`);
    const currentText = text
      .replaceAll(POINT_IN_TIME, '')
      .split('\n')
      .filter((line) => !line.includes('必须失败'))
      .join('\n');
    addError(
      errors,
      !/P2_01C_WORKTREE_PAUSED|P2-01C[^\n]{0,40}(?:暂停|在途)|0001[^\n]{0,20}0011/u.test(currentText),
      `${name} contains a stale current standing outside a point-in-time block`,
    );
  }

  for (const [name, text] of Object.entries(snapshot.historicalDocuments)) {
    addError(errors, text.includes(SUPERSEDED_MARKER), `${name} lacks a visible superseded marker`);
  }

  return errors;
}
