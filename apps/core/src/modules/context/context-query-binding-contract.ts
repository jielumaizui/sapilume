export type ContextQueryBinding =
  | {
      readonly kind: 'EXACT_SOURCE';
      readonly sourceRevisionId: string;
      readonly evidenceSpanId: string;
      readonly startUtf8Byte: number;
      readonly endUtf8Byte: number;
      readonly cwdRevisionRef: string | null;
      readonly queryTruncated: boolean;
      readonly termsVersion: string;
      readonly interpretation?: import('./task-query-model.js').TaskQueryInterpretation;
    }
  | { readonly kind: 'UNAVAILABLE'; readonly reason: 'SOURCE_NOT_READY' | 'SOURCE_MISMATCH' | 'CWD_UNAVAILABLE' | 'AMBIGUOUS_SOURCE' }
  | {
      readonly kind: 'WORKSHOP_EXACT_SOURCE';
      readonly commandId: string;
      readonly problemId: string;
      readonly executionId: string;
      readonly sourceRevisionId: string;
      readonly evidenceSpanId: string;
      readonly inputCutDigest: string;
      readonly queryTruncated: boolean;
      readonly termsVersion: string;
    };
