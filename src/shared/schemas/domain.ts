import { z } from 'zod'
import { noInput } from './credential'

export const domainCreateInput = z.strictObject({
  domainName: z.string().min(1),
})

export const domainVerifyInput = z.strictObject({
  id: z.string().min(1),
})

export const domainListInput = noInput

export type DomainCreateInput = z.infer<typeof domainCreateInput>
export type DomainVerifyInput = z.infer<typeof domainVerifyInput>
