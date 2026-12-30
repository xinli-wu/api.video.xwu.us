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
        return new ApiError(404, 'Video not found');
      case 'unavailable':
        return new ApiError(422, 'Video is not available to watch');
      default:
        return new ApiError(502, 'Video service is temporarily unavailable');
    }
  }
  return undefined;
};
