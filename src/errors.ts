export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export type YtDlpErrorKind = 'not_found' | 'unavailable' | 'failed';

export class YtDlpError extends Error {
  readonly kind: YtDlpErrorKind;

  constructor(kind: YtDlpErrorKind, message: string) {
    super(message);
    this.name = 'YtDlpError';
    this.kind = kind;
  }
}

export const toApiError = (error: unknown): ApiError | undefined => {
  if (error instanceof ApiError) return error;
  if (error instanceof YtDlpError) {
    switch (error.kind) {
      case 'not_found':
        return new ApiError(404, error.message);
      case 'unavailable':
        return new ApiError(422, error.message);
      default:
        return new ApiError(502, error.message);
    }
  }
  return undefined;
};
