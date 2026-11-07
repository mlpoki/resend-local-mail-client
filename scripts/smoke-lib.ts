import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The parts of `pnpm smoke` that can be wrong without a network.
 *
 * A-12's contract has three branches — no key, a key, a failure — and each has a
 * specific exit code. Those are exactly the sort of rules that silently break
 * when the script is edited, so they live here and are unit tested; `smoke.ts`
 * keeps only the calls that need a real key.
 */

export type Verdict = 'PASS' | 'FAIL' | 'SKIP'

export interface CheckResult {
  name: string
  verdict: Verdict
  detail: string
}

/** Every check this script knows. Used to reject a typo'd `--only` value. */
export const KNOWN_CHECKS = ['domain', 'sdk'] as const

export type CheckName = (typeof KNOWN_CHECKS)[number]

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Reads `RESEND_API_KEY` from the environment, falling back to `.env.local`.
 *
 * The environment wins: a CI run that injects a key must not be overridden by a
 * developer's local file, and that ordering is easy to reverse by accident.
 */
export function resolveApiKey(
  env: NodeJS.ProcessEnv = process.env,
  envFile: string = join(root, '.env.local'),
): string | null {
  const fromEnv = env['RESEND_API_KEY']?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv

  let text: string
  try {
    text = readFileSync(envFile, 'utf8')
  } catch {
    return null
  }
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*RESEND_API_KEY\s*=\s*(.*?)\s*$/.exec(line)
    const value = match?.[1]
    if (value !== undefined && value.length > 0) return value.replace(/^(['"])(.*)\1$/, '$2')
  }
  return null
}

/**
 * Parses `--only=a,b`.
 *
 * An empty list means "run everything". `--only=` with nothing after it is an
 * error rather than "everything": the user signalled a restriction, so silently
 * running the full suite would hide the typo.
 */
export function parseOnly(argv: readonly string[]): { names: string[]; error: string | null } {
  const argument = argv.find((value) => value.startsWith('--only='))
  if (argument === undefined) return { names: [], error: null }
  const raw = argument.slice('--only='.length)
  const names = raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0)
  if (names.length === 0) return { names: [], error: '--only= was given without a name' }
  return { names, error: null }
}

/** True when `secret` appears anywhere in `text`. */
export function hasSecret(text: string, secret: string): boolean {
  return secret.length >= 8 && text.includes(secret)
}

/** Formats one result line: fixed-width verdict, then name, then detail. */
export function formatResult(result: CheckResult): string {
  return `${result.verdict.padEnd(7)} ${result.name.padEnd(8)} ${result.detail}`
}

export interface RunChecksOptions {
  argv: readonly string[]
  apiKey: string | null
  /** The real checks, keyed by name. Only called when a key is present. */
  checks: Record<CheckName, (apiKey: string) => Promise<CheckResult>>
  sdkVersion?: string
}

export interface RunChecksOutcome {
  lines: string[]
  exitCode: number
}

/**
 * Runs the requested checks and decides the exit code.
 *
 * The three branches from A-12, each with a distinct outcome:
 *  - no key           → every selected check SKIPs, exit 0 (a fresh clone is not
 *                       a failure);
 *  - key, all pass    → exit 0;
 *  - key, any failure → exit 1, with the failure text kept for the log;
 *  - bad usage        → exit 2, because "you asked for something that does not
 *                       exist" is not the same as "a check failed".
 */
export async function runChecks(options: RunChecksOptions): Promise<RunChecksOutcome> {
  const { names, error } = parseOnly(options.argv)
  if (error !== null) return { lines: [`smoke: ${error}`], exitCode: 2 }

  const selected = names.length === 0 ? [...KNOWN_CHECKS] : names
  const unknown = selected.filter((name) => !(KNOWN_CHECKS as readonly string[]).includes(name))
  if (unknown.length > 0) {
    return {
      lines: [`smoke: unknown check(s) ${unknown.join(', ')}; known: ${KNOWN_CHECKS.join(', ')}`],
      exitCode: 2,
    }
  }

  const lines = [`resend sdk ${options.sdkVersion ?? 'resend@6.37.0'}`]
  const results: CheckResult[] = []

  if (options.apiKey === null) {
    for (const name of selected) {
      results.push({
        name,
        verdict: 'SKIP',
        detail: '没有 RESEND_API_KEY（环境变量或 .env.local）',
      })
    }
  } else {
    for (const name of selected) {
      try {
        results.push(await options.checks[name as CheckName](options.apiKey))
      } catch (failure) {
        results.push({
          name,
          verdict: 'FAIL',
          detail: failure instanceof Error ? failure.message : String(failure),
        })
      }
    }
  }

  lines.push(...results.map(formatResult))

  const failed = results.filter((result) => result.verdict === 'FAIL').length
  const passed = results.filter((result) => result.verdict === 'PASS').length
  lines.push(
    `\n${String(passed)} passed, ${String(failed)} failed, ${String(results.length - passed - failed)} skipped`,
  )

  return { lines, exitCode: failed > 0 ? 1 : 0 }
}
