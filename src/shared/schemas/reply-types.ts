export type ReplyFallbackTier = 'exact' | 'same_root_domain' | 'default' | 'none'

export interface ReplyPrepareResult {
  from: string | null
  /** 基于本地 domains 镜像判定的当前推荐 From 是否可发。 */
  fromSendable: boolean
  fallbackTier: ReplyFallbackTier
  /** 落到二级/三级/无可用身份时的明确原因文案（必须包含实际地址）；一级命中时为 null。 */
  fallbackReason: string | null
  /** 原信命中的收件地址（如果有）。 */
  matchedRecipient: string | null
  /** 回复目标收件人（优先原信 reply-to 头，其次 from_address 提取的裸邮箱）。 */
  to: string[]
  /** 回复主题（原主题以 Re: 开头则保持，否则加 "Re: "）。 */
  subject: string
  /** 原信 Message-ID（规范带尖括号 `<id>`），原信无 message_id 时为 null。 */
  inReplyTo: string | null
  /** 原信 References 追加原信 Message-ID（每项带尖括号 `<id>`，去重），原信无 message_id 时为 []。 */
  references: string[]
  /** 原信无 message_id（或退化判定）时为 true。 */
  threadUncertain: boolean
  /** `threadUncertain === true` 时的提示文案（必须包含「线程关系不确定」）。 */
  threadUncertainReason: string | null
}
