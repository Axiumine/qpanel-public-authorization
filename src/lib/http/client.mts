import type { ClientInfo } from '@axiumine/qpanel-common/http/client'

/** What a rate limit counts a caller by: the address, or one shared bucket for the callers whose address is unknown. */
export const UNKNOWN_CLIENT = 'unknown'

export function rateLimitIdentity(client: ClientInfo): string {
  return client.ip ?? UNKNOWN_CLIENT
}
