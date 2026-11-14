/**
 * The one disposition rule both provider implementations share.
 *
 * `content_disposition` on the *embedded* attachment list arrives as a raw nullable
 * database string (V-001 §4), not the `'inline' | 'attachment'` union the attachment
 * endpoint returns. Something has to normalise it, and until now both the SDK adapter and
 * the fake had their own copy — which is exactly the drift the domain half already paid
 * for once (`mapDomainFailure` exists because a duplicated status table made a fake
 * assert copy no user would ever see).
 *
 * So the rule lives here, once:
 *
 *  - a recognised literal wins;
 *  - otherwise a `content_id` decides, because that is the defining property of an
 *    inline image. This is what turns a `null` into `inline` rather than defaulting it to
 *    `attachment` and hiding the image from the renderer;
 *  - otherwise it is an ordinary attachment.
 *
 * The `raw` parameter is typed `string | null | undefined` rather than the narrow union
 * because the API's own type says the value is a DB string: an unexpected value must fall
 * through to the `content_id` rule instead of being trusted.
 */
export function normaliseDisposition(
  raw: string | null | undefined,
  contentId: string | null,
): 'inline' | 'attachment' {
  if (raw === 'inline' || raw === 'attachment') return raw
  return contentId !== null && contentId.length > 0 ? 'inline' : 'attachment'
}
