/** A hand-declared DSH provider. No key value, billing authorization or Smart Flash binding. */
import { beginsLikeKey } from '../src/endpoints.ts'
import { keyRefOf, planAccount, str, type AccountPlan } from './account-plan.ts'
import { customBaseURL, providerName } from './channels.ts'
import { CATALOG_PROFILES_0615 } from './profiles/catalog-0615.mjs'
import { isBailianConsole, plansForPage } from './profiles/catalog-search.mjs'
import { hideSecrets, holdsKey, keyStub, typedKey } from './secret-shape.ts'

export type CustomAccountDraft = { name: string; baseURL: string; api: string; model: string }
type Taken = { routes: readonly string[]; names: readonly string[]; refs: readonly string[] }
type Result = { plan: AccountPlan } | { error: 'name' | 'duplicate' | 'address' | 'protocol' | 'model' | 'occupied' }

// DSH's supportedProtocols(), also the tie-break order in account-plan. Smart Flash has a narrower set.
export const CUSTOM_ACCOUNT_APIS: readonly string[] = Object.freeze([
  'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
])

const folded = (s: string) => s.normalize('NFKC').trim().toLowerCase()
const refId = (s: string) => folded(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_')
const routeKey = (route: string) => keyRefOf(folded(route))

/** Apply the same alias rules when another window changes a provider after the form opened. */
export function claimsCustomKey(route: string, explicit: unknown, ref: string) {
  return routeKey(route) === ref || (typeof explicit === 'string' && refId(explicit) === ref)
}

export function* availableCustomRoutes({ routes, refs }: Pick<Taken, 'routes' | 'refs'>) {
  // Different route spellings can share the Models page's default key. Reserve explicit references too.
  const used = new Set(refs.map(refId))
  for (const route of routes) used.add(routeKey(route))
  for (let n = 1; n < 1000; n++) {
    const route = 'custom-' + n
    if (!used.has(keyRefOf(route))) yield route
  }
}

const credential = (text: string) => keyStub(text) || hideSecrets(text) !== text
  || /(?:^|[^a-z0-9])(?:t?tp-[\w-]|(?:api[-_]?key|key|(?:access[-_]?)?token|secret|password|authorization)\s*=)/i.test(text)

function credentialPath(path: string): boolean {
  // Check the value after each field, ignoring separators. A tenant ID alone may look like a key.
  const parts = path.split('/').map(s => s.trim()).filter(s => s && s !== '.')
  return parts.some((value, i) => {
    const field = parts[i - 1]
    if (!field) return false
    if (/^(?:api[-_]?key|access[-_]?token)$/i.test(field)) return true
    return /^(?:keys?|token|(?:api|auth)[-_]?token|bearer|secret|auth(?:orization)?|password)$/i.test(field)
      && (holdsKey(value) || /^[a-f0-9]{32,}$/i.test(value))
  })
}

export function customAccountAddress(raw: string): string | undefined {
  const base = customBaseURL(raw)
  if (!base || /^https:\/\/[^/]*@/i.test(raw)) return
  const url = new URL(base)
  if (url.port === '0' || plansForPage(base) || isBailianConsole(url.origin)) return
  // Check the original input and the path DSH will actually store. Keep legitimate escapes intact.
  let decoded: string, path: string
  try {
    decoded = decodeURIComponent(raw)
    path = decodeURIComponent(url.pathname)
  } catch { return }
  if (/[\p{C}\\?#]/u.test(decoded) || credential(decoded) || credentialPath(path)) return
  return base
}

/** The same boundary for hand-entered model IDs and the copy preview of a saved provider. */
export function validAccountModel(model: string): boolean {
  return !!model && !/[\s\p{C}\\?#%=]/u.test(model) && !credential(model)
    && model.split('/').every(part => !!part && part !== '.' && part !== '..' && !typedKey(part))
}

export function planCustomAccount(draft: CustomAccountDraft, taken: Taken): Result {
  const name = str(draft.name)
  if (!name || [...name].length > 40 || beginsLikeKey(name) || credential(name) || !providerName({ displayName: name }, ''))
    return { error: 'name' }
  if (taken.names.some(n => folded(n) === folded(name))) return { error: 'duplicate' }

  const baseURL = customAccountAddress(str(draft.baseURL) ?? '')
  if (!baseURL) return { error: 'address' }
  const { api } = draft
  if (!CUSTOM_ACCOUNT_APIS.includes(api)) return { error: 'protocol' }
  const model = str(draft.model)
  if (!model || !validAccountModel(model)) return { error: 'model' }

  const route = availableCustomRoutes(taken).next().value
  if (!route) return { error: 'occupied' }
  // DSH supplies its own capacity and modality defaults for an id-only model.
  const models = [{ id: model }]
  const plan = planAccount({ route, displayName: name, profile: { api, baseURL, models } }, { name, route }, undefined)
  if (plan.keyPlan) {
    // A copy can inherit a product. A new custom account cannot choose between owners of one address.
    const owners = CATALOG_PROFILES_0615.filter(p => p.exactBases.some(base => base === baseURL))
    if (owners.length !== 1) delete plan.keyPlan
    if (!plan.keyPlan || owners[0]?.api !== api) plan.profile.models = models
  }
  return { plan }
}
