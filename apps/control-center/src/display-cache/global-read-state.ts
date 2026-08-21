export type GlobalReadState<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready-data'; readonly data: T }
  | { readonly kind: 'ready-empty'; readonly data: T }
  | { readonly kind: 'updating'; readonly data: T }
  | { readonly kind: 'degraded'; readonly data: T }
  | { readonly kind: 'failed'; readonly error: unknown };

export function globalReadState<
  T extends {
    readonly readModel: {
      readonly readiness: 'CURRENT' | 'UPDATING' | 'DEGRADED' | 'FAILED';
      readonly lastErrorCode: string | null;
    };
  },
>(input: { readonly data: T | null; readonly queryError: unknown | null; readonly rowCount: number }): GlobalReadState<T> {
  if (input.queryError !== null) return { kind: 'failed', error: input.queryError };
  if (input.data === null) return { kind: 'loading' };
  switch (input.data.readModel.readiness) {
    case 'FAILED':
      return { kind: 'failed', error: input.data.readModel.lastErrorCode ?? 'READ_MODEL_FAILED' };
    case 'DEGRADED':
      return { kind: 'degraded', data: input.data };
    case 'UPDATING':
      return { kind: 'updating', data: input.data };
    case 'CURRENT':
      return input.rowCount === 0 ? { kind: 'ready-empty', data: input.data } : { kind: 'ready-data', data: input.data };
  }
}
