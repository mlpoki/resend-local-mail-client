import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  KNOWN_CHECKS,
  formatResult,
  hasSecret,
  parseOnly,
  resolveApiKey,
  runChecks,
  type CheckResult,
} from '../../scripts/smoke-lib'

/**
 * A-12's contract, asserted without a network.
 *
 * Each case is a promise the script makes to whoever runs it:
 *  - `pnpm smoke` on a fresh clone SKIPs and exits 0, so it never looks broken;
 *  - a real failure exits non-zero, so it cannot be mistaken for success;
 *  - `--only=typo` is an error, not a silent full run;
 *  - the key never appears in the output.
 */
const directories: string[] = []

function envFile(contents: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'smoke-env-'))
  directories.push(directory)
  const path = join(directory, '.env.local')
  writeFileSync(path, contents, 'utf8')
  return path
}

function passing(name: string): CheckResult {
  return { name, verdict: 'PASS', detail: 'ok' }
}

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
})

describe('key resolution', () => {
  it('prefers the environment over the local file', () => {
    // A CI-injected key must win; otherwise a developer's file silently decides
    // which account the smoke run touches.
    const path = envFile('RESEND_API_KEY=re_FROM_FILE_0001\n')
    expect(resolveApiKey({ RESEND_API_KEY: 're_FROM_ENV_0001' }, path)).toBe('re_FROM_ENV_0001')
  })

  it('falls back to .env.local', () => {
    const path = envFile('RESEND_API_KEY=re_FROM_FILE_0002\n')
    expect(resolveApiKey({}, path)).toBe('re_FROM_FILE_0002')
  })

  it('strips surrounding quotes', () => {
    const path = envFile('RESEND_API_KEY="re_QUOTED_0003"\n')
    expect(resolveApiKey({}, path)).toBe('re_QUOTED_0003')
  })

  it('returns null when neither source has a key', () => {
    expect(resolveApiKey({}, join(tmpdir(), 'definitely-absent-smoke-env'))).toBeNull()
    // An empty variable is not a key.
    expect(resolveApiKey({ RESEND_API_KEY: '   ' }, join(tmpdir(), 'absent'))).toBeNull()
  })
})

describe('--only parsing', () => {
  it('returns no names when the flag is absent, meaning "run everything"', () => {
    expect(parseOnly([])).toEqual({ names: [], error: null })
    expect(parseOnly(['--verbose'])).toEqual({ names: [], error: null })
  })

  it('splits a comma-separated list and trims', () => {
    expect(parseOnly(['--only=domain, sdk '])).toEqual({ names: ['domain', 'sdk'], error: null })
  })

  it('rejects an empty value instead of silently running everything', () => {
    expect(parseOnly(['--only=']).error).not.toBeNull()
  })
})

describe('secret detection', () => {
  it('finds the key in output', () => {
    expect(hasSecret('line with re_ABC12345 inside', 're_ABC12345')).toBe(true)
  })

  it('ignores a trivially short needle, so a 2-char key is not "leaked" everywhere', () => {
    expect(hasSecret('anything', 're')).toBe(false)
  })

  it('returns false when the text is clean', () => {
    expect(hasSecret('PASS    domain   1 个域名', 're_ABC12345')).toBe(false)
  })
})

describe('result formatting', () => {
  it('keeps the verdict in a fixed column so greps stay reliable', () => {
    expect(formatResult({ name: 'domain', verdict: 'PASS', detail: 'x' })).toMatch(/^PASS {4}domain {2}/)
    expect(formatResult({ name: 'sdk', verdict: 'SKIP', detail: 'x' })).toMatch(/^SKIP {4}sdk {5}/)
  })
})

describe('runChecks', () => {
  it('skips every check and exits 0 when there is no key', async () => {
    const checks = {
      domain: vi.fn(async () => passing('domain')),
      sdk: vi.fn(async () => passing('sdk')),
    }
    const outcome = await runChecks({ argv: [], apiKey: null, checks })

    expect(outcome.exitCode).toBe(0)
    expect(outcome.lines.filter((line) => line.startsWith('SKIP'))).toHaveLength(2)
    // No key means no network: neither check may run.
    expect(checks.domain).not.toHaveBeenCalled()
    expect(checks.sdk).not.toHaveBeenCalled()
  })

  it('exits 0 when every selected check passes', async () => {
    const outcome = await runChecks({
      argv: ['--only=domain'],
      apiKey: 're_TEST',
      checks: {
        domain: async () => passing('domain'),
        sdk: async () => passing('sdk'),
      },
    })

    expect(outcome.exitCode).toBe(0)
    expect(outcome.lines.some((line) => line.startsWith('PASS'))).toBe(true)
    // `--only` really restricts the run: no *result* line for `sdk`. The version
    // header also contains "sdk", hence matching on the verdict column.
    expect(outcome.lines.some((line) => /^(PASS|FAIL|SKIP)\s+sdk/.test(line))).toBe(false)
  })

  it('exits non-zero when a check fails', async () => {
    const outcome = await runChecks({
      argv: ['--only=domain'],
      apiKey: 're_TEST',
      checks: {
        domain: async () => ({ name: 'domain', verdict: 'FAIL', detail: '0 domains' }),
        sdk: async () => passing('sdk'),
      },
    })

    expect(outcome.exitCode).toBe(1)
    expect(outcome.lines.some((line) => line.startsWith('FAIL'))).toBe(true)
  })

  it('turns a thrown check into a FAIL rather than crashing the run', async () => {
    // A network error inside one check must not abort the others silently.
    const outcome = await runChecks({
      argv: [],
      apiKey: 're_TEST',
      checks: {
        domain: async () => {
          throw new Error('Unable to fetch data.')
        },
        sdk: async () => passing('sdk'),
      },
    })

    expect(outcome.exitCode).toBe(1)
    expect(outcome.lines.some((line) => line.startsWith('FAIL') && line.includes('Unable to fetch'))).toBe(
      true,
    )
    // The other check still ran.
    expect(outcome.lines.some((line) => line.startsWith('PASS'))).toBe(true)
  })

  it('rejects an unknown check name with exit code 2', async () => {
    const outcome = await runChecks({
      argv: ['--only=domian'],
      apiKey: 're_TEST',
      checks: { domain: async () => passing('domain'), sdk: async () => passing('sdk') },
    })

    expect(outcome.exitCode).toBe(2)
    expect(outcome.lines.join(' ')).toContain('domian')
  })

  it('runs every known check when no --only is given', async () => {
    const seen: string[] = []
    const outcome = await runChecks({
      argv: [],
      apiKey: 're_TEST',
      checks: {
        domain: async () => {
          seen.push('domain')
          return passing('domain')
        },
        sdk: async () => {
          seen.push('sdk')
          return passing('sdk')
        },
      },
    })

    expect(seen.sort()).toEqual([...KNOWN_CHECKS].sort())
    expect(outcome.exitCode).toBe(0)
  })
})
