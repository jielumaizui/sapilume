/** Stable file written only by Sapilume's Cline plugin installer. */
export const CLINE_INSTALLATION_ID_FILENAME = '.sapilume-installation-id';
export const CLINE_INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;

/** Public Cline metadata marks model-only reminders/context with zero user run span. */
export function isClineSyntheticUserMetadata(metadata: unknown): boolean {
  return typeof metadata === 'object' && metadata !== null && (metadata as { readonly userRunSpan?: unknown }).userRunSpan === 0;
}
