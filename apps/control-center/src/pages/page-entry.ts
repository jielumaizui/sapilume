/**
 * Route-owned values are resolved by AppRouter and injected into page entries.
 * Pages therefore consume routing metadata without importing the app layer.
 */
export interface PageEntryProps {
  readonly eyebrow: string;
  readonly title: string;
  readonly displayTitle: string;
  readonly gardenPath: string;
  readonly dataPrivacyPath: string;
}
