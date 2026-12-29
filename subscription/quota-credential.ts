import { keyNamed } from './channels-helpers.ts'
import { isManagementKey, validateQuotaCredential } from './quota-adapters/credential-kind.mjs'
export { validateQuotaCredential }

const kinds = ['bearer-sk-mg-v1', 'bearer-sk-nano-mgmt'] as const
export type QuotaCredentialKind = typeof kinds[number]
export type QuotaCredentialRef = `${string}:quota`

/** The colon deliberately puts this outside the host's apiKeyEnv namespace. */
export function quotaCredentialRef(ref: string): QuotaCredentialRef | undefined {
  return keyNamed(ref) ? `${ref}:quota` : undefined
}

function isQuotaKind(kind: unknown): kind is QuotaCredentialKind {
  return kinds.some(known => known === kind)
}

/** Log only presence. Even a short or invalid key has no safe suffix. */
export function maskQuotaCredential(value: unknown): string {
  return value == null || value === '' ? '' : '***'
}

type Lookup = (ref: string) => Promise<{ value?: unknown } | symbol | null | undefined>

/** Bind both lookups to the raw credential store. Neither resolver falls back to the other slot. */
export function createCredentialResolvers(lookup: Lookup) {
  async function read(slot: string) {
    try {
      const entry = await lookup(slot)
      if (entry != null && typeof entry !== 'symbol') return { value: entry.value }
    } catch {
      // Credential stores may include the raw key in their error messages.
      throw Error('INVALID_PROVIDER_BINDING')
    }
  }

  return Object.freeze({
    async resolveCredential(ref: string): Promise<{ value: string } | undefined> {
      if (!keyNamed(ref)) return
      const value = (await read(ref))?.value
      if (typeof value !== 'string' || !/^[!-~]+$/.test(value)) return
      // Never send a management key pasted into the inference field.
      if (isManagementKey(value)) return
      return { value }
    },

    async resolveQuotaCredential(ref: string, kind: QuotaCredentialKind): Promise<string | undefined> {
      if (!isQuotaKind(kind)) throw Error('INVALID_CREDENTIAL')
      const slot = quotaCredentialRef(ref)
      if (!slot) return
      const value = (await read(slot))?.value
      if (value === undefined) return
      if (!validateQuotaCredential(kind, value)) throw Error('INVALID_CREDENTIAL')
      return value
    },
  })
}
