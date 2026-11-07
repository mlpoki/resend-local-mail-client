import { z } from 'zod'

export const addressListInput = z.undefined()

export type AddressListInput = z.infer<typeof addressListInput>
