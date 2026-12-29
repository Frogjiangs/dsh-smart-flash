import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { asObject, renameWithRetry, writeDurableFile } from './files.ts'
import { GATEWAY_WIRES, isRetiredGemini, type GatewayClientSummary, type GatewayCommand, type GatewayWire } from './gateway-contract.ts'
import { isModelId } from './harness/gateway-target.mjs'
import { createTokenIssuer } from './harness/loopback-security.mjs'
import { getHarness } from './harness/templates/index.mjs'
import { ensurePrivateFile } from './posix-perms.mjs'

export const wireOf = {
  'openai-chat': 'chat', 'openai-responses': 'responses', 'anthropic-messages': 'messages', 'gemini-generate': 'gemini',
} as const
type Scope = Pick<GatewayClientSummary, 'model' | 'wire' | 'harnessId'>
type Grant = GatewayClientSummary & { generation: number; digest: string }
const uuid = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
const exact = (row: object, keys: string[]) => Object.keys(row).length === keys.length && keys.every(k => Object.hasOwn(row, k))
function scopeOK(row: Record<string, unknown>, saved = false) {
  const harness = typeof row.harnessId === 'string' && getHarness(row.harnessId)
  return harness && harness.id === row.harnessId && harness.transport === 'http' && isModelId(row.model)
    && GATEWAY_WIRES.includes(row.wire as GatewayWire)
    && (harness.wires.includes(wireOf[row.wire as GatewayWire]) || (saved && isRetiredGemini(row)))
}

export function parseGatewayCommand(raw: unknown): GatewayCommand {
  const row = asObject(raw)
  if (row) switch (row.kind) {
    case 'gatewayTools':
    case 'gatewayStatus':
      if (exact(row, ['kind'])) return { kind: row.kind }
      break
    case 'setGatewayEnabled':
      if (exact(row, ['kind', 'enabled']) && typeof row.enabled === 'boolean') return { kind: row.kind, enabled: row.enabled }
      break
    case 'setGatewayMeteredPools':
      if (exact(row, ['kind', 'allow']) && typeof row.allow === 'boolean') return { kind: row.kind, allow: row.allow }
      if (exact(row, ['kind', 'allow', 'accounts']) && row.allow === true && Array.isArray(row.accounts) && row.accounts.length
        && row.accounts.length <= 1000 && row.accounts.every(id => typeof id === 'string' && id.length > 0 && id.length <= 256)
        && new Set(row.accounts).size === row.accounts.length) return row as GatewayCommand
      break
    case 'gatewayConnect':
      if (exact(row, ['kind', 'ticket']) && uuid(row.ticket)) return row as GatewayCommand
      break
    case 'gatewayPreview':
    case 'gatewayCreateClient':
      if (exact(row, ['kind', 'harnessId', 'model', 'wire']) && scopeOK(row)) return row as GatewayCommand
      break
    case 'gatewayCheck':
    case 'gatewayDisconnect':
    case 'gatewayRotateClient':
    case 'gatewayRevokeClient':
      if (exact(row, ['kind', 'clientId']) && uuid(row.clientId)) return row as GatewayCommand
  }
  throw Error('INVALID_GATEWAY_COMMAND')
}

function checkFile(file: string) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o600) !== 0o600)) throw Error('STORE_ERROR')
  ensurePrivateFile(file)
  return true
}

function load(file: string) {
  const rows = new Map<string, Grant>()
  if (!checkFile(file)) return rows
  const saved = asObject(JSON.parse(readFileSync(file, 'utf8')))
  if (!saved || !exact(saved, ['version', 'clients']) || saved.version !== 1 || !Array.isArray(saved.clients)) throw Error('STORE_ERROR')
  const digests = new Set<string>()
  for (const item of saved.clients) {
    const row = asObject(item)
    if (!row || !exact(row, ['clientId', 'harnessId', 'model', 'wire', 'generation', 'maskedPrefix', 'digest'])
      || !scopeOK(row, true) || !uuid(row.clientId) || rows.has(item.clientId) || !Number.isSafeInteger(row.generation)
      || item.generation < 1 || typeof row.maskedPrefix !== 'string' || !/^[\w-]{6}…$/.test(row.maskedPrefix)
      || typeof row.digest !== 'string' || !/^[a-f0-9]{64}$/.test(row.digest) || digests.has(row.digest)) throw Error('STORE_ERROR')
    rows.set(item.clientId, item)
    digests.add(row.digest)
  }
  return rows
}

/** The tool of each token on file. For counting only, so a file that cannot be read has none. */
export function savedTools(dir: string): ReadonlyMap<string, string> {
  try { return new Map([...load(join(dir, 'clients.json'))].map(([id, grant]) => [id, grant.harnessId])) } catch { return new Map() }
}

export function openGrants(dir: string) {
  const file = join(dir, 'clients.json')
  let rows = load(file), pending: Scope | undefined
  // Keep retired records in the issuer so revoke still commits their removal, but never authenticate them.
  const retired = new Set([...rows.values()].filter(isRetiredGemini).map(c => c.clientId))
  const issuer = createTokenIssuer({
    records: rows.values(),
    commit(clientId, next) {
      const current = rows.get(clientId), scope = current ?? pending
      const replacement = new Map(rows)
      if (next) {
        const generation = (current?.generation ?? 0) + 1
        if (!scope || isRetiredGemini(scope) || !Number.isSafeInteger(generation)) throw Error('INVALID_CLIENT')
        const { model, wire, harnessId } = scope
        replacement.set(clientId, { clientId, model, wire, harnessId, generation, ...next })
      } else replacement.delete(clientId)
      const temp = join(dir, randomUUID() + '.tmp')
      // A peer may have revoked a grant or installed a newer format since this issuer opened.
      if (!isDeepStrictEqual(load(file), rows)) throw Error('STORE_ERROR')
      writeDurableFile(temp, JSON.stringify({ version: 1, clients: [...replacement.values()] }))
      try { renameWithRetry(temp, file) }
      catch (error) { try { unlinkSync(temp) } catch {} throw error }
      rows = replacement
    },
  })
  return {
    issuer: retired.size ? Object.freeze({ ...issuer, verify(authorization: string | undefined) {
      const id = issuer.verify(authorization)
      return id && retired.has(id) ? undefined : id
    } }) : issuer,
    get: (id: string) => rows.get(id),
    list: () => [...rows.values()].map(({ digest, generation, ...summary }) => summary),
    create(scope: Scope, issue: (id: string) => string) {
      const clientId = randomUUID()
      pending = scope
      try { return { clientId, token: issue(clientId) } }
      finally { pending = undefined }
    },
  }
}
export type GatewayGrants = ReturnType<typeof openGrants>
