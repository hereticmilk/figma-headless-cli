export type FigDiffErrorCode =
  | 'E_USAGE'
  | 'E_READ'
  | 'E_PARSE'
  | 'E_INVALID_DOCUMENT'
  | 'E_UNSUPPORTED_VALUE'
  | 'E_INVALID_REFERENCE'
  | 'E_HASH_COLLISION'
  | 'E_INTERNAL_COVERAGE'
  | 'E_SERIALIZE'
  | 'E_WRITE'
  // Remote sources (spec-v2 §8). They share the table of spec §9.2 rather than
  // forming a second one, because one run may read a local `.fig` and a remote
  // file at once and a caller switches on one code set. `E_PROJECT` reports
  // Inspect projection and semantic-diff invariant failures.
  | 'E_REMOTE_URL'
  | 'E_AUTH'
  | 'E_REMOTE_ACCESS'
  | 'E_VERSION'
  | 'E_RATE_LIMIT'
  | 'E_NETWORK'
  | 'E_PROJECT';

export class FigDiffError extends Error {
  readonly code: FigDiffErrorCode;

  constructor(
    code: FigDiffErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'FigDiffError';
    this.code = code;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatFigDiffError(error: unknown): string {
  if (error instanceof FigDiffError) {
    return `${error.code}: ${error.message}`;
  }

  return `E_INVALID_DOCUMENT: ${errorMessage(error)}`;
}

export function withErrorContext<T>(context: string, operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof FigDiffError) {
      throw new FigDiffError(error.code, `${context}: ${error.message}`, {
        cause: error,
      });
    }
    throw error;
  }
}
