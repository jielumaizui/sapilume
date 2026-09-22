import type { SqliteDatabase } from './database.js';

/** Context owns the controlled UI render fact, never the review lifecycle. */
export class SqliteContextReviewRenderStore {
  constructor(private readonly db: SqliteDatabase) {}

  record(input: { readonly opportunityId: string; readonly presentationRef: string; readonly renderedAtMs: number }): void {
    if (
      this.db.run(
        `INSERT INTO ct_p5_review_render_receipts
       (opportunity_id, presentation_ref, surface_subject, renderer_generation, rendered_at_ms)
       VALUES (?, ?, 'WORKSHOP', 1, ?)
       ON CONFLICT(presentation_ref) DO NOTHING`,
        input.opportunityId,
        input.presentationRef,
        input.renderedAtMs,
      ).changes !== 1
    ) {
      const existing = this.db.get<{ opportunity_id: string }>(
        'SELECT opportunity_id FROM ct_p5_review_render_receipts WHERE presentation_ref = ?',
        input.presentationRef,
      );
      if (existing?.opportunity_id !== input.opportunityId) throw new Error('JUDGMENT_REVIEW_RENDER_CONFLICT');
    }
  }
}
