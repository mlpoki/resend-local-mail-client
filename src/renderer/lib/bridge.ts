/**
 * The renderer's one door onto the preload bridge.
 *
 * `window.api` is `undefined` when the preload script failed to load — an Electron packaging
 * mistake, not a user condition — and every caller needs the same answer to that. Five modules had
 * their own copy of this three-line function (four stores, plus the detail page), which meant five
 * chances to forget the guard and produce "Cannot read properties of undefined (reading 'mail')"
 * instead of a sentence someone can act on.
 *
 * Throwing rather than returning `undefined` is deliberate: a store that got `undefined` back
 * would have to decide what to do without IPC, and the only honest thing to do is fail. The
 * renderers that call this are inside `try` blocks that turn a thrown error into copy
 * (`describeFailure`), and a local, non-IPC error keeps its own message — which is why this one is
 * written for a human to read.
 */
export function bridge(): NonNullable<Window['api']> {
  const api = window.api
  if (!api) throw new Error('IPC bridge is unavailable')
  return api
}
