/**
 * Error codes shared by the main process and the renderer.
 *
 * The user-visible behaviour for each code lives in `docs/v1-scope.md` §8.
 * `NOT_IMPLEMENTED` is internal to the skeleton: a whitelisted channel exists in
 * the contract but its handler is registered by a later task.
 */
export const APP_ERROR_CODES = [
  'AUTH_INVALID',
  'AUTH_PERMISSION_DENIED',
  'NETWORK_ERROR',
  'RATE_LIMITED',
  'DOMAIN_NOT_VERIFIED',
  'DNS_NOT_READY',
  'INVALID_EMAIL',
  'INVALID_ARGUMENT',
  'RECEIVE_FAILED',
  'ATTACHMENT_FAILED',
  'DATABASE_ERROR',
  'STORAGE_ERROR',
  'UNKNOWN_ERROR',
  'NOT_IMPLEMENTED',
] as const

export type AppErrorCode = (typeof APP_ERROR_CODES)[number]

export interface AppError {
  code: AppErrorCode
  message: string
}

/** Thrown by handlers to return a typed `Err` instead of an `UNKNOWN_ERROR`. */
export class AppErrorException extends Error {
  readonly code: AppErrorCode

  constructor(code: AppErrorCode, message: string) {
    super(message)
    this.name = 'AppErrorException'
    this.code = code
  }
}
