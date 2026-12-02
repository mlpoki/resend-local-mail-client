import { z } from 'zod'

// The service validates email format so it can return §8's field-level INVALID_EMAIL.
const addressInput = z.string().trim().min(1).max(320)

export const identityCreateInput = z.strictObject({
  emailAddress: addressInput,
  displayName: z.string().max(200).optional(),
  replyTo: addressInput.optional(),
  isDefault: z.boolean().optional(),
})

export const identitySetDefaultInput = z.strictObject({
  id: z.string().min(1),
})

/**
 * `identity.update` — §5's `{ id, displayName?, replyTo? }`.
 *
 * ## Why `emailAddress` is declared here only to be refused
 *
 * §5 does not list `emailAddress`, and the rule behind that omission is
 * "地址本身不可改，改地址等同于新建身份" (`docs/v1-scope.md` §6.4). A strict schema
 * already refuses the field — but refuses it the *same way* it refuses a typo,
 * with the router's fixed `Invalid arguments for identity.update`, which is
 * exactly the message that cannot tell the user "changing the address means
 * creating a new identity".
 *
 * So the field is declared and rejected by the handler instead. The distinction
 * that keeps this honest: **this field can never succeed.** There is no code path
 * in which supplying `emailAddress` changes an address — the handler refuses the
 * call outright before writing. What it buys is the one thing Zod cannot express:
 * a reason.
 *
 * `null` is allowed on `displayName` / `replyTo` and means "clear it". With
 * `exactOptionalPropertyTypes` an absent key and an explicit `undefined` are
 * already different types, but the dangerous reading is the other one: absent
 * must mean "leave alone", so clearing needs a value of its own, and `null` is
 * what SQLite stores for an absent column.
 */
export const identityUpdateInput = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().max(200).nullable().optional(),
  replyTo: addressInput.nullable().optional(),
  /** Declared only so the refusal can explain itself. Never writes anything. */
  emailAddress: z.string().min(1).optional(),
})

export const identityDeleteInput = z.strictObject({
  id: z.string().min(1),
})

export type IdentityCreateInput = z.infer<typeof identityCreateInput>
export type IdentitySetDefaultInput = z.infer<typeof identitySetDefaultInput>
export type IdentityUpdateInput = z.infer<typeof identityUpdateInput>
export type IdentityDeleteInput = z.infer<typeof identityDeleteInput>
