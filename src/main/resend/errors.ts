import { AppErrorException, type AppErrorCode } from '../../shared/errors'

/**
 * Outcome classification for outbound `emails.send` failures (ADR-0004 & C-09).
 *
 * - `retryable_before_reach`: the request provably never reached Resend
 *   (connection refused, DNS lookup failure), so automatic retry is safe.
 * - `terminal_failed`: Resend explicitly rejected the request (4xx); retrying the
 *   same payload will not help and the record transitions to `failed`.
 * - `unknown`: the request may or may not have been accepted by Resend (timeout,
 *   5xx, 429, socket reset after connect). Never auto-retried; requires user review.
 */
export type SendDisposition = 'retryable_before_reach' | 'terminal_failed' | 'unknown'

export class SendProviderError extends AppErrorException {
  readonly disposition: SendDisposition
  readonly statusCode: number | null
  readonly transportCode: string | null

  constructor(
    code: AppErrorCode,
    message: string,
    disposition: SendDisposition,
    statusCode: number | null = null,
    transportCode: string | null = null,
  ) {
    super(code, message)
    this.name = 'SendProviderError'
    this.disposition = disposition
    this.statusCode = statusCode
    this.transportCode = transportCode
  }
}

interface TransportRule {
  codes: readonly string[]
  disposition: SendDisposition
  defaultMessage: (code: string) => string
}

const TRANSPORT_RULES: readonly TransportRule[] = [
  {
    codes: ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EHOSTUNREACH', 'ENETUNREACH'],
    disposition: 'retryable_before_reach',
    defaultMessage: (code) => `Could not reach Resend (${code})`,
  },
  {
    codes: ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'],
    disposition: 'unknown',
    defaultMessage: () => 'Resend did not respond in time.',
  },
  {
    codes: ['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'],
    disposition: 'unknown',
    defaultMessage: (code) => `Connection interrupted (${code})`,
  },
]

interface ErrorShape {
  statusCode?: unknown
  name?: unknown
  message?: unknown
  code?: unknown
  cause?: unknown
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function extractTransportCode(error: unknown, depth = 0): string | null {
  if (depth > 4 || typeof error !== 'object' || error === null) return null
  const shape = error as ErrorShape
  const code = asNonEmptyString(shape.code)
  if (code !== null) return code
  if (shape.cause !== undefined && shape.cause !== null) {
    return extractTransportCode(shape.cause, depth + 1)
  }
  return null
}

function extractMessage(error: unknown): string | null {
  if (error instanceof Error) {
    const direct = asNonEmptyString(error.message)
    if (direct !== null) return direct
  }
  if (typeof error === 'object' && error !== null) {
    const shape = error as ErrorShape
    const direct = asNonEmptyString(shape.message)
    if (direct !== null) return direct
    if (shape.cause instanceof Error) {
      return asNonEmptyString(shape.cause.message)
    }
  }
  return null
}

function classifyTransport(code: string | null, message: string | null): SendProviderError | null {
  if (code === null && message === null) return null
  for (const rule of TRANSPORT_RULES) {
    const matchedCode =
      code !== null
        ? rule.codes.includes(code)
          ? code
          : null
        : rule.codes.find((candidate) => message!.includes(candidate)) ?? null
    if (matchedCode !== null) {
      return new SendProviderError(
        'NETWORK_ERROR',
        message ?? rule.defaultMessage(matchedCode),
        rule.disposition,
        null,
        matchedCode,
      )
    }
  }
  return null
}

function isUnverifiedDomainMessage(message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('not verified') || lower.includes('unverified')
}

function isApiKeyMessage(message: string): boolean {
  return message.toLowerCase().includes('api key')
}

function mapValidationCode(detail: string): AppErrorCode {
  return isUnverifiedDomainMessage(detail) ? 'DOMAIN_NOT_VERIFIED' : 'INVALID_ARGUMENT'
}

/**
 * Maps any thrown error or Resend SDK error payload from `emails.send` into a
 * {@link SendProviderError} carrying both `AppErrorCode` and `SendDisposition`.
 */
export function mapSendFailure(error: unknown): SendProviderError {
  if (error instanceof SendProviderError) return error

  if (error instanceof AppErrorException) {
    const disposition: SendDisposition = error.code === 'NETWORK_ERROR' ? 'unknown' : 'terminal_failed'
    return new SendProviderError(error.code, error.message, disposition)
  }

  const message = extractMessage(error)
  const directTransport = classifyTransport(extractTransportCode(error), message)
  if (directTransport !== null) return directTransport

  if (error instanceof Error && error.name === 'AbortError') {
    return new SendProviderError(
      'NETWORK_ERROR',
      message ?? 'Resend did not respond in time.',
      'unknown',
      null,
      'ETIMEDOUT',
    )
  }

  if (typeof error === 'object' && error !== null) {
    const shape = error as ErrorShape
    const name = asNonEmptyString(shape.name)
    const statusCode = typeof shape.statusCode === 'number' ? shape.statusCode : null

    if (statusCode !== null) {
      const detail = message ?? 'Resend 拒绝了发信请求'

      if (statusCode === 401) {
        return new SendProviderError('AUTH_INVALID', detail, 'terminal_failed', statusCode)
      }

      if (statusCode === 400) {
        const code: AppErrorCode =
          name === 'invalid_api_key' || isApiKeyMessage(detail) ? 'AUTH_INVALID' : 'INVALID_ARGUMENT'
        return new SendProviderError(code, detail, 'terminal_failed', statusCode)
      }

      if (statusCode === 403) {
        const code: AppErrorCode =
          name === 'validation_error' ? mapValidationCode(detail) : 'AUTH_PERMISSION_DENIED'
        return new SendProviderError(code, detail, 'terminal_failed', statusCode)
      }

      if (statusCode === 422) {
        return new SendProviderError(mapValidationCode(detail), detail, 'terminal_failed', statusCode)
      }

      if (statusCode === 429) {
        // §6.4: only pre-reach / 4xx validation errors retry; rate-limit / 5xx fall into unknown.
        return new SendProviderError('RATE_LIMITED', detail, 'unknown', statusCode)
      }

      if (statusCode >= 500) {
        return new SendProviderError('UNKNOWN_ERROR', detail, 'unknown', statusCode)
      }

      if (statusCode >= 400 && statusCode < 500) {
        return new SendProviderError('INVALID_ARGUMENT', detail, 'terminal_failed', statusCode)
      }
    }

    if ('statusCode' in shape && shape.statusCode === null) {
      const fromMsg = classifyTransport(null, message)
      if (fromMsg !== null) return fromMsg
      return new SendProviderError(
        'NETWORK_ERROR',
        message ?? 'Could not reach Resend',
        'unknown',
        null,
        null,
      )
    }
  }

  const fromMessage = classifyTransport(null, message)
  if (fromMessage !== null) return fromMessage

  return new SendProviderError(
    'UNKNOWN_ERROR',
    message ?? 'Send failed with an unexpected error',
    'unknown',
    null,
    null,
  )
}
