import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger } from '../../src/main/log'

const FAKE_KEY = 're_FAKE_KEY_0123456789abcdef'
const FAKE_TOKEN = 'secret-token-987654321'

const createdDirectories: string[] = []

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'resend-log-'))
  createdDirectories.push(directory)
  return directory
}

function readCurrentLog(directory: string): string {
  const file = join(directory, 'application.log')
  return existsSync(file) ? readFileSync(file, 'utf8') : ''
}

afterEach(() => {
  for (const directory of createdDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('application log', () => {
  it('redacts API keys and credentials before writing to disk', () => {
    const directory = makeDirectory()
    const logger = createLogger({ directory })

    logger.info({
      module: 'credential',
      operation: 'set',
      message: `Verification failed for ${FAKE_KEY}`,
      details: {
        headers: { Authorization: `Bearer ${FAKE_TOKEN}` },
        apiKey: FAKE_KEY,
        hint: `re-use ${FAKE_KEY} elsewhere`,
      },
    })
    logger.error({
      operation: 'send',
      message: 'Upstream rejected the request',
      error: new Error(`The key ${FAKE_KEY} and header Bearer ${FAKE_TOKEN} leaked into an error`),
    })

    const content = readCurrentLog(directory)
    expect(content).not.toContain(FAKE_KEY)
    expect(content).not.toContain(FAKE_TOKEN)
    expect(content).toContain('[REDACTED]')
  })

  it('writes one JSON line per event with time, module, operation and requestId', () => {
    const directory = makeDirectory()
    const logger = createLogger({ directory, now: () => new Date(2026, 10, 7, 9, 30, 0) })

    logger.info({ module: 'ipc', operation: 'mail.get', requestId: 'request-1' })
    logger.warn({ module: 'ipc', operation: 'sync.run', message: 'Slow sync' })

    const lines = readCurrentLog(directory).trim().split('\n')
    expect(lines).toHaveLength(2)

    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>
      expect(record['time']).toBe('2026-11-07T01:30:00.000Z')
      expect(typeof record['module']).toBe('string')
      expect(typeof record['operation']).toBe('string')
      expect(record['requestId']).toBeTruthy()
    }

    const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
    const second = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>
    expect(first['requestId']).toBe('request-1')
    expect(first['level']).toBe('info')
    // A request id that the caller did not supply is generated per line.
    expect(second['requestId']).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('keeps today in application.log and archives previous days by date', () => {
    const directory = makeDirectory()
    let current = new Date(2026, 10, 7, 9, 0, 0)
    const logger = createLogger({ directory, now: () => current })

    logger.info({ operation: 'first-day' })
    current = new Date(2026, 10, 8, 9, 0, 0)
    logger.info({ operation: 'second-day' })

    expect(readdirSync(directory).sort()).toEqual([
      'application-2026-11-07.log',
      'application.log',
    ])
    expect(readFileSync(join(directory, 'application-2026-11-07.log'), 'utf8')).toContain(
      '"operation":"first-day"',
    )
    expect(readCurrentLog(directory)).toContain('"operation":"second-day"')
  })

  it('archives a log left over from an earlier run before writing today', () => {
    const directory = makeDirectory()
    const current = join(directory, 'application.log')
    const previousDay = new Date(2026, 10, 6, 9, 0, 0)
    writeFileSync(current, '{"operation":"yesterday"}\n')
    utimesSync(current, previousDay, previousDay)

    const logger = createLogger({ directory, now: () => new Date(2026, 10, 7, 9, 0, 0) })
    logger.info({ operation: 'today' })

    expect(readdirSync(directory).sort()).toEqual([
      'application-2026-11-06.log',
      'application.log',
    ])
    expect(readFileSync(join(directory, 'application-2026-11-06.log'), 'utf8')).toContain(
      '"operation":"yesterday"',
    )
    expect(readCurrentLog(directory)).toContain('"operation":"today"')
  })

  it('creates the log directory on first write', () => {
    const directory = join(makeDirectory(), 'nested', 'logs')
    const logger = createLogger({ directory })
    logger.info({ operation: 'startup' })

    expect(existsSync(join(directory, 'application.log'))).toBe(true)
  })
})
