import type { PhysicalCall } from './anti-loop.js'

export interface TokenIssuer {
  /** Returns the raw 32-byte random token encoded as unpadded base64url. */
  issue(clientId: string): string
  verify(authorization: string | undefined): string | undefined
  revoke(clientId: string): boolean
  close(): void
}
export type LoopbackRequest = Readonly<{
  socket: Readonly<{ remoteAddress?: string, localPort?: number }>
  rawHeaders: readonly string[]
  method?: string
  url?: string
}>
export type InboundHeaders = Readonly<Record<string, string | readonly string[] | undefined>>
export type OutboundHeaders = Partial<Record<'accept' | 'content-type' | 'anthropic-version' | 'anthropic-beta', string>>
export function createTokenIssuer(options?: {
  records?: Iterable<{ clientId: string; digest: string }>
  commit?: (clientId: string, next?: { digest: string; maskedPrefix: string }) => void
}): TokenIssuer
/** Pass the original Node IncomingMessage. Rejections throw an Error with a static code. */
export function validateLoopbackRequest(
  request: LoopbackRequest, issuer: TokenIssuer, physical?: PhysicalCall
): Readonly<{ clientId: string }>
export function authenticateGatewayRequest(
  request: LoopbackRequest, issuer: TokenIssuer, physical?: PhysicalCall
): { clientId: string, target: import('./gateway-target.js').GatewayTarget }
export function sanitizeOutboundHeaders(headers: InboundHeaders, allowedBetas?: readonly string[]): OutboundHeaders

export { validateLoopbackRequest as verifyLoopbackIngress }
