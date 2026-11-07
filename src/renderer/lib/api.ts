import type { AppErrorCode } from '../../shared/errors'

/**
 * Renderer-side helpers for the `Result` envelope.
 *
 * The renderer never sees an exception from IPC — every call resolves to
 * `{ ok }` — so call sites unwrap explicitly and render a message from the
 * shared error code rather than from a thrown string.
 */
export class IpcFailure extends Error {
  readonly code: AppErrorCode

  constructor(code: AppErrorCode, message: string) {
    super(message)
    this.name = 'IpcFailure'
    this.code = code
  }
}

/** Unwraps an `Ok` or throws {@link IpcFailure} carrying the shared error code. */
export function expectOk<T>(result: { ok: true; data: T } | { ok: false; error: { code: AppErrorCode; message: string } }): T {
  if (result.ok) return result.data
  throw new IpcFailure(result.error.code, result.error.message)
}

/**
 * Awaits an IPC call and returns its data, or throws {@link IpcFailure}.
 *
 * The preload surface types every channel as `Result<unknown>` because the
 * bridge is channel-agnostic (`src/shared/ipc.ts`). This is the single place
 * that narrowing to a response type happens, so call sites stay honest about
 * what each channel returns instead of spreading casts.
 */
export async function callIpc<T>(
  invoke: () => Promise<{ ok: true; data: unknown } | { ok: false; error: { code: AppErrorCode; message: string } }>,
): Promise<T> {
  return expectOk(await invoke()) as T
}

/**
 * User-facing copy for the codes this task can produce (`docs/v1-scope.md` §8).
 *
 * These are deliberately not the raw `AppError.message`: the main process keeps
 * detail out of the renderer on purpose, and a network failure must not read
 * like a bad key. Copy is chosen by code, so the user never sees an internal
 * message even when the main process supplies one.
 */
const ERROR_COPY: Record<AppErrorCode, string> = {
  AUTH_INVALID: 'Key 无效或已被撤销。请到 Resend 重新复制一个 Key。',
  AUTH_PERMISSION_DENIED: '这个 Key 的权限不足，无法读取账户信息。',
  NETWORK_ERROR: '连不上 Resend。检查网络后重试，Key 本身可能没有问题。',
  RATE_LIMITED: 'Resend 暂时限流，稍等一会儿再试。',
  DOMAIN_NOT_VERIFIED: '发件域名还没验证通过。',
  DNS_NOT_READY: 'DNS 记录还没生效。',
  INVALID_EMAIL: '地址格式不对。',
  INVALID_ARGUMENT: '输入不完整，请检查后再试。',
  RECEIVE_FAILED: '这封信的内容没同步下来，可以重试。',
  ATTACHMENT_FAILED: '附件下载失败，可以重试。',
  DATABASE_ERROR: '写入本地数据失败了。详细信息在应用日志里（设置 › 打开数据目录 › logs）。',
  STORAGE_ERROR:
    '本地存储没写成功：可能是磁盘写入失败，也可能是系统密钥保护不可用。详细信息在应用日志里（logs/application.log）。',
  UNKNOWN_ERROR: '出了点意外。请重试；若持续出现，把应用日志发我。',
  NOT_IMPLEMENTED: '这个功能还没做完。',
}

/** Copy for one error code, for callers that already have the envelope. */
export function describeCode(code: AppErrorCode): string {
  return ERROR_COPY[code] ?? ERROR_COPY.UNKNOWN_ERROR
}

/**
 * Turns anything thrown by a call site into user-facing copy.
 *
 * An `IpcFailure` is mapped by its code, never by its message. A local,
 * non-IPC error (a missing bridge, a bug) keeps its own message because that is
 * not something the main process chose to withhold.
 */
export function describeFailure(error: unknown): string {
  if (error instanceof IpcFailure) return describeCode(error.code)
  if (error instanceof Error && error.message.length > 0) return error.message
  return ERROR_COPY.UNKNOWN_ERROR
}
