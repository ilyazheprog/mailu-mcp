export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
    public retryable = false,
  ) {
    super(message);
  }
}
export function assert(
  condition: unknown,
  code: string,
  message: string,
): asserts condition {
  if (!condition) throw new AppError(code, message);
}
export function publicError(error: unknown) {
  return error instanceof AppError
    ? { code: error.code, message: error.message, retryable: error.retryable }
    : {
        code: "INTERNAL_ERROR",
        message:
          "Operation failed; inspect the private audit log or connection status.",
        retryable: false,
      };
}
