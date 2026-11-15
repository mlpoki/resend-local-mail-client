import { AppErrorException } from '../../shared/errors'

/**
 * The HTTP plumbing shared by every download this app makes.
 *
 * Two downloads exist — B-05's `cid:` inliner and B-06's attachment fetch — and they make
 * the same three decisions. Each was first written inside its own module, which is how the
 * two drifted: a fix to one timeout bound or one refusal message did not reach the other.
 * Sharing them here means "a hung request is bounded" and "a refusal is retryable" each
 * have one implementation.
 *
 * What is deliberately *not* shared: the retry policy. The inliner re-signs a URL because a
 * `cid:` image can be resolved again cheaply; the attachment service re-signs once and
 * distinguishes a transport failure, because its caller has a retry button and a user
 * watching. Those are different products of the same primitives, so each keeps its own loop.
 */

/** The `fetch` this app needs, declared structurally so no DOM lib is required. */
export interface HttpResponseLike {
  ok: boolean
  status: number
  arrayBuffer(): Promise<ArrayBuffer>
}

export type HttpFetch = (url: string) => Promise<HttpResponseLike>

/**
 * Awaits `promise`, rejecting as `NETWORK_ERROR` with `message` once `timeoutMs` elapses.
 *
 * `fetch` has no cross-runtime timeout option here, and a hung CDN would otherwise hold a
 * sync round open indefinitely — the scheduler refuses to start a second round while one is
 * in flight, so one stuck image means no mail arrives at all. The same is true of the
 * attachment path with a user watching a spinner.
 *
 * The caller passes the message because the two features say different things to the user
 * ("图片下载超时" vs "附件下载超时") and that distinction is the only difference between them.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new AppErrorException('NETWORK_ERROR', message))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * The error a refused HTTP response becomes, by status code.
 *
 * `null` status means no response arrived at all (a transport failure), which §8 buckets as
 * offline; anything else is `ATTACHMENT_FAILED`, the code §8 routes to a retry button.
 */
export function httpFailure(status: number | null, subject: string): AppErrorException {
  if (status === null) {
    return new AppErrorException('NETWORK_ERROR', `${subject}下载失败，请检查网络后重试。`)
  }
  return new AppErrorException('ATTACHMENT_FAILED', `${subject}下载失败（HTTP ${String(status)}）。`)
}
