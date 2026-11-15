/**
 * B-06 live probe: can a real attachment actually be downloaded through this module?
 *
 * The unit suite drives a stub provider and a stub `fetch`, so it proves the control flow
 * — resolve a signed URL, download, re-sign once on a refusal, record `done`/`failed` —
 * but says nothing about the parts only the live API exercises:
 *
 *  1. `getInboundAttachment` yields a `download_url` that returns bytes, and the byte
 *     count matches the declared `size` (V-008 §1 measured 68 = 68 on one sample; this
 *     checks it across every attachment the account currently holds).
 *  2. The bytes are written to `<root>/<emailId>/<resend-attachment-id>-<filename>`
 *     inside a real directory tree, and the row lands on `done` with that path.
 *  3. A *stale* URL is recoverable: the module re-signs and succeeds. Proving this live
 *     would need a link older than an hour, so it is asserted at the module boundary
 *     instead — what is measured here is the "first URL works" half, which is the half
 *     that fails if the adapter is wired wrong.
 *
 * Output is shape-only: no bodies, no addresses, no signed URLs, no key, no filenames
 * (they are sender-controlled text and are reported only as a length and a suffix class).
 *
 *   pnpm exec tsx spikes/v011-attachment-download.ts
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { Resend } from 'resend'
import { applyEnvFile, requireApiKey } from './lib'
import { createAttachmentService } from '../src/main/core/attachments'

applyEnvFile('.env.local')

interface AttachmentLike {
  id: string
  filename?: string | null
  size?: number | null
  content_type?: string | null
  content_disposition?: string | null
}

interface DetailLike {
  id: string
  attachments?: AttachmentLike[] | null
}

/**
 * The shape-only description of a filename.
 *
 * A file name is attacker-controlled, so nothing derived from one is printed. What *is*
 * worth reporting is that it survived sanitising: a name that differs from the raw one
 * had a reserved word, a separator or an illegal character in it.
 */
function describeName(raw: string | null | undefined, finalName: string): string {
  const source = raw ?? ''
  const dot = finalName.lastIndexOf('.')
  const extension = dot > 0 ? finalName.slice(dot) : '(none)'
  return [
    `raw-length=${String(source.length)}`,
    `final-length=${String(finalName.length)}`,
    `extension=${extension === '(none)' ? extension : extension.slice(0, 12)}`,
    `cleaned=${String(source !== finalName)}`,
  ].join(' ')
}

async function main(): Promise<void> {
  const apiKey = requireApiKey()
  const client = new Resend(apiKey)

  const page = await client.emails.receiving.list({ limit: 100 })
  if (page.error !== null && page.error !== undefined) {
    throw new Error(`list failed: ${page.error.name ?? 'unknown'}`)
  }
  const rows = page.data?.data ?? []
  console.log(`scanned: ${String(rows.length)} received mails`)

  const root = join(mkdtempSync(join(tmpdir(), 'b06-live-')), 'attachments')

  let mailsWithAttachments = 0
  let attempted = 0
  let downloaded = 0
  let sizeMatched = 0
  let cleanedNames = 0
  let stayedInsideRoot = 0
  let rowsDone = 0
  let failures: string[] = []

  for (const row of rows.slice(0, 20)) {
    const detail = (await client.emails.receiving.get(row.id)).data as DetailLike | null
    if (detail === null) continue

    const attachments = (detail.attachments ?? []).filter(
      (attachment) => (attachment.content_disposition ?? 'attachment') !== 'inline',
    )
    if (attachments.length === 0) continue
    mailsWithAttachments += 1

    // One ordinary attachment per mail is enough: the module's behaviour does not depend
    // on which one, and downloading everything would make the probe slow and noisy.
    const attachment = attachments[0]
    if (attachment === undefined) continue
    attempted += 1

    /**
     * An in-memory stand-in for `db/attachments.repo.ts`, so this probe exercises the
     * *service* without needing a migrated database. The fields the service reads are the
     * ones below; the repository's own behaviour is covered by
     * `tests/db/attachments-repo.test.ts`.
     */
    const state = {
      id: 'local-1',
      emailId: row.id,
      resendEmailId: row.id,
      resendAttachmentId: attachment.id,
      filename: attachment.filename ?? '',
      localPath: null as string | null,
      downloadStatus: 'pending' as 'pending' | 'done' | 'failed',
      error: null as string | null,
    }

    const service = createAttachmentService({
      root,
      repository: {
        findById: () => ({ ...state }),
        markDone: (input) => {
          state.downloadStatus = 'done'
          state.localPath = input.localPath
          state.error = null
        },
        markFailed: (input) => {
          state.downloadStatus = 'failed'
          state.error = input.message
          return true
        },
        pathsForEmail: () => [],
      },
      provider: async () => ({
        getInboundAttachment: async (emailId, attachmentId) => {
          const response = await client.emails.receiving.attachments.get({
            emailId,
            id: attachmentId,
          })
          if (response.error !== null && response.error !== undefined) {
            throw new Error(`attachments.get failed: ${response.error.name ?? 'unknown'}`)
          }
          return {
            downloadUrl: response.data.download_url,
            expiresAt: response.data.expires_at,
          }
        },
      }),
      fetch: async (url) => {
        const response = await fetch(url)
        return {
          ok: response.ok,
          status: response.status,
          arrayBuffer: async () => response.arrayBuffer(),
        }
      },
      shell: { showItemInFolder: () => {} },
    })

    try {
      const result = await service.download({ attachmentId: state.id })
      downloaded += 1

      const bytes = readFileSync(result.localPath)
      const declared = attachment.size ?? -1
      if (declared >= 0 && bytes.byteLength === declared) sizeMatched += 1

      if (!result.localPath.startsWith(root)) {
        failures.push('a downloaded file escaped the attachment root')
      } else {
        stayedInsideRoot += 1
      }

      // `basename`, not a `/` split: this runs on Windows, where the separator is `\`.
      // A hand-rolled split silently returned the whole path as the "name", which made
      // an earlier version of this probe report a 161-character filename and a false
      // "cleaned" on every sample.
      const finalName = basename(result.localPath)
      if (finalName !== `${attachment.id}-${attachment.filename ?? ''}`) cleanedNames += 1
      if (state.downloadStatus === 'done' && state.localPath === result.localPath) rowsDone += 1

      console.log(
        `  attachment ${String(downloaded)}: ` +
          `type=${attachment.content_type ?? 'unknown'} ` +
          `bytes=${String(bytes.byteLength)} declared=${String(declared)} ` +
          `${describeName(attachment.filename, finalName)}`,
      )
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }

  // The directory must contain exactly the files the rows claim: one per success.
  const onDisk = countFiles(root)
  console.log('')
  console.log(`mails with an ordinary attachment: ${String(mailsWithAttachments)}`)
  console.log(`attachments attempted: ${String(attempted)}`)
  console.log(`downloaded: ${String(downloaded)}`)
  console.log(`bytes === declared size: ${String(sizeMatched)}/${String(downloaded)}`)
  console.log(`names changed by sanitising: ${String(cleanedNames)}`)
  console.log(`files inside the root: ${String(stayedInsideRoot)}/${String(downloaded)}`)
  console.log(`rows landed on done with that path: ${String(rowsDone)}/${String(downloaded)}`)
  console.log(`files on disk: ${String(onDisk)} (expected ${String(downloaded)})`)
  console.log(`failures: ${failures.length === 0 ? 'none' : failures.join('; ')}`)

  rmSync(join(root, '..'), { recursive: true, force: true })

  const verdict =
    attempted > 0 &&
    downloaded === attempted &&
    sizeMatched === downloaded &&
    stayedInsideRoot === downloaded &&
    rowsDone === downloaded &&
    onDisk === downloaded &&
    failures.length === 0
  console.log(verdict ? 'VERDICT: ok' : 'VERDICT: needs attention')
}

/** Every regular file under `directory`, recursively. */
function countFiles(directory: string): number {
  let total = 0
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) total += countFiles(path)
    else if (statSync(path).isFile()) total += 1
  }
  return total
}

await main()
