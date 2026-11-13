/** Physical Action charges: BODY keeps its historical measured/reserved values; GUARD accumulates and retains its one pending reserve. */
export function actionStepComputeChargeSql(alias?: 'step'): string {
  const prefix = alias === undefined ? '' : `${alias}.`;
  return (
    `COALESCE(${prefix}compute_elapsed_ms,${prefix}reserved_compute_ms,0)` + `+${prefix}guard_charged_compute_ms+COALESCE(${prefix}guard_reserved_compute_ms,0)`
  );
}
