import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Application log for the main process.
 *
 * One JSON line per event, always carrying `time`, `module`, `operation` and
 * `requestId`. The line is redacted before it reaches disk: API keys (`re_…`),
 * bearer tokens and any field named like a credential never leave the process.
 */
export type LogLevel = 'info' | 'warn' | 'error'

export interface LogFields {
  module?: string
  operation: string
  requestId?: string
  message?: string
  error?: unknown
  details?: unknown
}

export interface Logger {
  readonly directory: string
  info(fields: LogFields): void
  warn(fields: LogFields): void
  error(fields: LogFields): void
  child(module: string): Logger
}

export interface LoggerOptions {
  directory: string
  now?: () => Date
}

const REDACTED = '[REDACTED]'
const API_KEY_PATTERN = /\bre_[A-Za-z0-9_-]+/g
const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/-]+/gi
const SECRET_KEY_PATTERN = /authorization|api[-_]?key|password|secret/i
const LOG_FILE = 'application.log'

function redactText(text: string): string {
  return text.replace(API_KEY_PATTERN, REDACTED).replace(BEARER_PATTERN, `$1${REDACTED}`)
}

function summarizeError(error: unknown): unknown {
  if (error instanceof Error) {
    return { name: error.name, message: redactText(error.message) }
  }
  return redactValue(error)
}

function redactValue(value: unknown, key?: string, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]'
  if (typeof value === 'string') {
    return key !== undefined && SECRET_KEY_PATTERN.test(key) ? REDACTED : redactText(value)
  }
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => redactValue(item, key, depth + 1))
  if (value instanceof Error) return summarizeError(value)

  const redacted: Record<string, unknown> = {}
  for (const [childKey, childValue] of Object.entries(value)) {
    redacted[childKey] = redactValue(childValue, childKey, depth + 1)
  }
  return redacted
}

/** Local calendar day, used for the daily log split. */
function dayKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function createLogger(options: LoggerOptions): Logger {
  const now = options.now ?? (() => new Date())
  const state: { day?: string; directoryReady?: boolean } = {}

  function rotate(previousDay: string): void {
    const current = join(options.directory, LOG_FILE)
    if (!existsSync(current)) return
    appendFileSync(join(options.directory, `application-${previousDay}.log`), readFileSync(current))
    rmSync(current)
  }

  function ensureDirectory(): void {
    if (state.directoryReady) return
    mkdirSync(options.directory, { recursive: true })
    state.directoryReady = true
  }

  function write(level: LogLevel, fields: LogFields, fixedModule?: string): void {
    const timestamp = now()
    const day = dayKey(timestamp)
    if (state.day === undefined) {
      // First write in this process: a log left by an earlier run may belong to
      // an earlier day. Archive it by its own date instead of appending into it.
      const current = join(options.directory, LOG_FILE)
      if (existsSync(current)) {
        const previousDay = dayKey(statSync(current).mtime)
        if (previousDay !== day) rotate(previousDay)
      }
    } else if (state.day !== day) {
      rotate(state.day)
    }
    state.day = day

    const record: Record<string, unknown> = {
      time: timestamp.toISOString(),
      level,
      module: fixedModule ?? fields.module ?? 'app',
      operation: fields.operation,
      requestId: fields.requestId ?? randomUUID(),
    }
    if (fields.message !== undefined) record['message'] = redactText(fields.message)
    if (fields.error !== undefined) record['error'] = summarizeError(fields.error)
    if (fields.details !== undefined) record['details'] = redactValue(fields.details)

    ensureDirectory()
    // Redact the serialised line as well: a secret embedded in a string that
    // arrived as an error message or a nested object must not slip through.
    appendFileSync(join(options.directory, LOG_FILE), `${redactText(JSON.stringify(record))}\n`, 'utf8')
  }

  function scoped(module: string): Logger {
    return {
      directory: options.directory,
      info: (fields) => write('info', fields, module),
      warn: (fields) => write('warn', fields, module),
      error: (fields) => write('error', fields, module),
      child: (nested) => scoped(`${module}:${nested}`),
    }
  }

  return {
    directory: options.directory,
    info: (fields) => write('info', fields),
    warn: (fields) => write('warn', fields),
    error: (fields) => write('error', fields),
    child: scoped,
  }
}

let activeLogger: Logger | undefined

export function initAppLogger(directory: string): Logger {
  activeLogger = createLogger({ directory })
  return activeLogger
}

export function getLogger(): Logger {
  if (!activeLogger) throw new Error('Application logger has not been initialised')
  return activeLogger
}
