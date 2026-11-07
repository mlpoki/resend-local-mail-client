import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A-08's import boundary, enforced instead of described:
 * "grep -rn \"from 'resend'\" src | grep -v '^src/main/resend/' 为空".
 *
 * The grep in the spec is a manual check that someone has to remember to run.
 * This asserts the same rule from the test suite, so importing the SDK into a
 * business module fails CI rather than being noticed in review — or not at all.
 *
 * Both import forms are covered: a static `from 'resend'` and a dynamic
 * `import('resend')`, because the second would slip past a naive grep.
 */
const SOURCE_ROOT = join(process.cwd(), 'src')
const ALLOWED_DIRECTORY = join(SOURCE_ROOT, 'main', 'resend')

function collectSources(directory: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectSources(path))
      continue
    }
    if (/\.(ts|vue)$/.test(entry.name)) found.push(path)
  }
  return found
}

/** True when the file imports the SDK package in any of the usual forms. */
function importsSdk(source: string): boolean {
  return /(?:from\s+|require\(\s*|import\(\s*)['"]resend['"]/.test(source)
}

describe('provider boundary', () => {
  it('imports the Resend SDK only from src/main/resend/', () => {
    const offenders = collectSources(SOURCE_ROOT)
      .filter((path) => !path.startsWith(ALLOWED_DIRECTORY + sep))
      .filter((path) => importsSdk(readFileSync(path, 'utf8')))
      .map((path) => relative(process.cwd(), path))

    expect(offenders).toEqual([])
  })

  it('actually finds the SDK inside the allowed directory', () => {
    // Negative control. Without this, a broken `importsSdk` (or a wrong root)
    // would make the previous test pass for the wrong reason — the exact
    // failure mode issue 03 hit with an assertion that could never fail.
    const inside = collectSources(ALLOWED_DIRECTORY).filter((path) =>
      importsSdk(readFileSync(path, 'utf8')),
    )
    expect(inside.length).toBeGreaterThan(0)
  })

  it('detects each import form the rule is meant to catch', () => {
    // The matcher itself, checked directly, so a refactor cannot widen it into
    // something that matches nothing.
    expect(importsSdk(`import { Resend } from 'resend'`)).toBe(true)
    expect(importsSdk(`const { Resend } = require('resend')`)).toBe(true)
    expect(importsSdk(`const sdk = await import('resend')`)).toBe(true)
    expect(importsSdk(`import { Resend } from 'resend-extra'`)).toBe(false)
    expect(importsSdk(`import type { Domain } from './domain-types'`)).toBe(false)
  })

  it('keeps the core and db modules free of electron', () => {
    // `docs/v1-scope.md` §3: both directories must stay unit-testable in plain
    // Node. A domains module that imports `electron` could no longer be tested
    // without a window, which is how the domain repository gets its coverage.
    const directories = [join(SOURCE_ROOT, 'main', 'core'), join(SOURCE_ROOT, 'main', 'db')]
    const offenders = directories.flatMap((directory) =>
      collectSources(directory)
        .filter((path) => /from\s+['"]electron['"]/.test(readFileSync(path, 'utf8')))
        .map((path) => relative(process.cwd(), path)),
    )

    expect(offenders).toEqual([])
    expect(statSync(ALLOWED_DIRECTORY).isDirectory()).toBe(true)
  })
})
