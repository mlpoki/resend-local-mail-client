import { z } from 'zod'
import { noInput } from './credential'

export const addressListInput = noInput

export type AddressListInput = z.infer<typeof addressListInput>
