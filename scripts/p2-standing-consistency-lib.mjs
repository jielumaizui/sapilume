export const SUPERSEDED_MARKER = 'CURRENT_STANDING_SUPERSEDES_THIS_POINT_IN_TIME_SECTION';

const POINT_IN_TIME = /<!-- SAPILUME_POINT_IN_TIME_BEGIN -->[\s\S]*?<!-- SAPILUME_POINT_IN_TIME_END -->/gu;
const MIGRATION = /^SAPILUME_GLOBAL_V1_MIGRATIONS_0001_TO_(\d{4})_ACTIVE_OLD_PROJECT_MIGRATIONS_HISTORICAL_ONLY$/u;
const CONNECTOR = /^CONNECTOR_V(\d+)$/u;
const CURRENT_STANDING_PROJECTION = /当前(?:\s+standing|执行投影)[：:]\s*`([^`\r\n]+)`/u;

export function canonicalStandingFromManifest(manifest) {
  const migrationMax = manifest.migration?.match(MIGRATION)?.[1] ?? 'INVALID';
  return `${manifest.current_slice} / ${manifest.next_slice} / SAPILUME_GLOBAL_V1_0001_TO_${migrationMax} / ${manifest.connector_contract}`;
}

function addError(errors, condition, message) {
  if (!condition) errors.push(message);
}

function projectsCurrentStanding(text, canonicalStanding) {
  return text.match(CURRENT_STANDING_PROJECTION)?.[1] === canonicalStanding;
}

export function validateP2Standing(snapshot) {
  const errors = [];
  const manifest = snapshot.manifest.status;
  const migrationMatch = manifest.migration?.match(MIGRATION);
  const migrationMax = migrationMatch ? Number(migrationMatch[1]) : undefined;
  const connectorMatch = manifest.connector_contract?.match(CONNECTOR);
  const connectorVersion = connectorMatch ? Number(connectorMatch[1]) : undefined;
  const canonicalStanding = canonicalStandingFromManifest(manifest);

  addError(errors, manifest.next_slice === 'NEXT_SLICE_NOT_STARTED', 'manifest next_slice is stale');
  addError(errors, manifest.phase?.includes(manifest.current_slice), 'manifest phase does not project current_slice');
  addError(
    errors,
    manifest.product_source?.includes(manifest.current_slice),
    'manifest product_source does not project current_slice',
  );
  addError(errors, migrationMax !== undefined, 'manifest migration range is invalid');
  addError(errors, connectorVersion !== undefined, 'manifest connector contract is invalid');
  addError(
    errors,
    snapshot.productHead.startsWith(manifest.current_product_head),
    'manifest current_product_head does not match the product repository',
  );
  if (migrationMax !== undefined) {
    addError(
      errors,
      snapshot.migrationIds.join(',') === Array.from({ length: migrationMax }, (_, index) => index + 1).join(','),
      `active migrations are not the consecutive 0001-${String(migrationMax).padStart(4, '0')} range`,
    );
  }
  if (connectorVersion !== undefined) {
    addError(
      errors,
      snapshot.connectorVersion === connectorVersion,
      'canonical connector contract does not match the product repository',
    );
  }
  const connectorRuntime = snapshot.connectorRuntime;
  addError(
    errors,
      connectorRuntime !== undefined &&
      connectorRuntime.sharedContract.includes('AGENT_CONNECTOR_CONTRACT_VERSION') &&
      connectorRuntime.genericRoutes.includes("'/internal/v2/connector/events'") &&
      connectorRuntime.codexHook.includes('@sapilume/agent-connector-bridge/core-client') &&
      connectorRuntime.codexHook.includes('client.event(') &&
      connectorRuntime.claudeCodeHook.includes('@sapilume/agent-connector-bridge/core-client') &&
      connectorRuntime.claudeCodeHook.includes('client.event(') &&
      !Object.values(connectorRuntime).some((source) =>
        /@sapilume\/contracts\/connector-contract|codex-v13|internal\/v1|\bv13\b/u.test(source)),
    'connector vNext runtime is incomplete or retains a v13 compatibility path',
  );

  for (const [name, text] of Object.entries(snapshot.currentDocuments)) {
    addError(
      errors,
      projectsCurrentStanding(text, canonicalStanding),
      `${name} does not project the canonical standing from its current projection`,
    );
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
