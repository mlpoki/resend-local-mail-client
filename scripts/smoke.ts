/**
 * `pnpm smoke` — the repeatable real-contract check (A-12).
 *
 * Every other test in this repo runs against a fake transport, because CI has no
 * account and a suite that needs one is a suite nobody runs. That leaves a real
 * gap: the fakes encode what the API is *believed* to do. This script is the one
 * place that checks that belief against `api.resend.com` with a real key.
 *
 * Contract (A-12):
 *  - no key → every check SKIPs and the exit code is 0;
 *  - with a key → `domain` passes, or the run fails with a non-zero exit code;
 *  - any real failure → non-zero exit code;
 *  - output never contains the key or a message body.
 *
 * `--only=<names>` restricts the run (comma separated). Unknown names are an
 * error rather than a silent no-op: `--only=domian` must not look like success.
 *
 * The selection and reporting logic lives in `scripts/smoke-lib.ts`, so the parts
 * that can be wrong without a network are unit-tested. This file is the thin
 * entry point plus the calls that need a key.
 *
 * Usage: pnpm smoke [--only=domain]
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkProvider } from '../src/main/resend/sdk-provider'
import { mapDomainStatus } from '../src/main/core/domain-status'
import {
  hasSecret,
  parseOnly,
  resolveApiKey,
  runChecks,
  type CheckResult,
} from './smoke-lib'

async function checkDomain(apiKey: string): Promise<CheckResult> {
  const provider = createSdkProvider({ apiKey, timeoutMs: 20_000 })
  const domains = await provider.listDomains()

  // A-09: "对真实 Key 列出域名并打印数量（>0 才算通）".
  if (domains.length === 0) {
    return { name: 'domain', verdict: 'FAIL', detail: 'Resend 返回 0 个域名；这一项要求至少 1 个' }
  }

  const statuses = domains.map((domain) => `${mapDomainStatus(domain.status)}(${domain.status})`)
  const receiving = domains.filter((domain) => domain.canReceive).length
  // Names and DNS values are public data, but the key and any message body are
  // not; only counts and mapped statuses are printed.
  return {
    name: 'domain',
    verdict: 'PASS',
    detail:
      `${String(domains.length)} 个域名；可收件 ${String(receiving)} 个；` +
      `状态 ${[...new Set(statuses)].join(', ')}`,
  }
}

/**
 * Proves the SDK adapter still parses what the API sends.
 *
 * Separate from `domain` on purpose: that one asserts the *account* has a domain,
 * which a valid new account legitimately fails. This one only asserts the call
 * itself works, so it distinguishes "your account is empty" from "the adapter no
 * longer understands the API".
 */
async function checkSdk(apiKey: string): Promise<CheckResult> {
  const provider = createSdkProvider({ apiKey, timeoutMs: 20_000 })
  const domains = await provider.listDomains()
  return {
    name: 'sdk',
    verdict: 'PASS',
    detail: `domains.list 解析成功，${String(domains.length)} 个域名`,
  }
}

/**
 * The installed SDK version, read from its own manifest.
 *
 * A-12 requires the run to print the SDK version. A literal would keep printing
 * `6.37.0` after an upgrade, which is the one moment the line matters.
 */
function installedSdkVersion(): string {
  const manifestPath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    'resend',
    'package.json',
  )
  try {
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const version = (manifest as { version?: unknown }).version
    if (typeof version === 'string') return `resend@${version}`
  } catch {
    // Fall through to the declared dependency range.
  }
  return 'resend@unknown'
}

const apiKey = resolveApiKey()

const outcome = await runChecks({
  argv: process.argv.slice(2),
  apiKey,
  sdkVersion: installedSdkVersion(),
  checks: { domain: checkDomain, sdk: checkSdk },
})

for (const line of outcome.lines) console.log(line)

// The key must never reach stdout (§7.1). This is a real guard rather than
// ceremony: an SDK failure message is unstructured text.
if (apiKey !== null && hasSecret(outcome.lines.join('\n'), apiKey)) {
  console.error('smoke: refusing to pass — the API key appeared in the output')
  process.exitCode = 1
} else if (outcome.exitCode !== 0) {
  process.exitCode = outcome.exitCode
}
