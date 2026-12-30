import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Dependencies, Flags, WritableClient } from '../scripts/cli/contracts.js'
import { planPatch } from '../scripts/cli/config-patch.mjs'
import { configTarget, snapshot } from '../scripts/cli/config-targets.mjs'
import { doctor } from '../scripts/cli/doctor.mjs'
import { init, settingsFor } from '../scripts/cli/init.mjs'
import { registry } from '../scripts/cli/registry.mjs'
import { runScan } from '../scripts/cli/scan-cmd.mjs'
import { runStatus } from '../scripts/cli/status-cmd.mjs'
import { CliError, publicCode } from '../scripts/cli/usage.mjs'
import { planVscodeByokEnable, vscodeSettingsTarget } from '../scripts/cli/vscode-settings.mjs'
import { writeDurableFile } from './files.ts'
import { isRetiredGemini, tokenVariable, type GatewayClientSummary, type GatewayModelSummary, type GatewayPreview, type GatewaySelection } from './gateway-contract.ts'
import { wireOf, type GatewayGrants } from './gateway-grants.ts'
import { windowsUserEnv, type UserEnv } from './gateway-user-env.ts'
import type { Gateway } from './harness/gateway-server.mjs'
import { formerLimits, getHarness, takesContextWindow, takesOutputLimit } from './harness/templates/index.mjs'
import { entry, removeByokSetting, removeEntry, removeStart, saveReceipt, upgrade, type Receipt } from './gateway-upgrade.ts'
import { hermesElsewhere } from './hermes-elsewhere.ts'
import { besideState, contentDigest, extraState, installExtra, launcher, removeExtra, startTarget, written } from './gateway-launch.ts'

export interface ConnectionOptions extends Pick<Dependencies, 'env' | 'homedir' | 'beforePublish'> {
  windows?: boolean
  userEnv?: UserEnv
}

type Preview = GatewaySelection & GatewayPreview & { receipt: Receipt }
// Older releases can remove all of a client's entries or none. Never grant them ownership of a partial pair.
const hasEntry = (r: Receipt) => r.owned || !!r.jsonScope
const failed = (error = 'WRITE_FAILED') => ({ ok: false as const, error })
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0

// Use the installed package even when it isn't on PATH. Windows PowerShell and sh quote paths differently.
function cliCommand(windows: boolean) {
  const path = fileURLToPath(new URL('../scripts/smart-flash-cli.mjs', import.meta.url))
  return "node '" + path.replaceAll("'", windows ? "''" : "'\\''") + "'"
}

export function createConnections(dir: string, options: ConnectionOptions = {}) {
  const { windows = process.platform === 'win32', userEnv = windowsUserEnv(), ...config } = options
  const deps = { ...config, panelBackup: true }
  const cli = registry(deps), creating = new Set<string>()
  const rotations = new Map<string, { previous: string; saving?: Promise<unknown> }>()
  const pending = new Map<string, Preview>(), busy = new Set<string>(), upgrading = new Map<string, Promise<void>>()
  // The v1 grant file stays readable by earlier releases. A receipt contains only the public patch parameters.
  const receipts = new Map<string, Receipt>(), session = new Map<string, string>()
  const changed = new Set<string>(), updateFailed = new Set<string>()
  const file = (id: string) => join(dir, 'connection-' + id + '.json')
  function restore(grants: GatewayGrants) {
    pending.clear()
    receipts.clear()
    changed.clear()
    updateFailed.clear()
    for (const { clientId, harnessId } of grants.list()) {
      const path = file(clientId), stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 8192) continue
      try {
        const r = JSON.parse(readFileSync(path, 'utf8'))
        if (r.version === undefined && r.schemaVersion === undefined &&
          positive(r.port) && r.port <= 65535 && typeof r.owned === 'boolean' &&
          (r.created === undefined || typeof r.created === 'boolean') &&
          (r.target === undefined || typeof r.target === 'string' && r.target.startsWith('~/')) &&
          (r.extra === undefined || typeof r.extra === 'string') &&
          [r.mainDigest, r.createdDigest, r.extraDigest, r.besideDigest].every(v => v === undefined || typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) &&
          [r.extraBytes, r.contextWindow].every(v => v === undefined || positive(v)) &&
          (r.maxOutputTokens === undefined || positive(r.maxOutputTokens)) &&
          (r.images === undefined || typeof r.images === 'boolean') &&
          (r.jsonScope === undefined || ((r.owned || (harnessId === 'nanobot' && r.created === false && r.jsonScope?.added?.length === 1)) &&
            Array.isArray(r.jsonScope?.added) && r.jsonScope.added.length > 0 &&
            r.jsonScope.added.length <= 2 && r.jsonScope.added.every((p: unknown) => typeof p === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(p)) &&
            typeof r.jsonScope.digest === 'string' && /^[a-f0-9]{64}$/.test(r.jsonScope.digest))) &&
          (r.byokListCreated === undefined || (r.byokListCreated === true && r.created === true && r.owned)) &&
          (r.byokBlank === undefined || (r.byokBlank === true && r.byokSetting === 'updated')) &&
          (r.byokSetting === undefined || r.byokSetting === 'created' || r.byokSetting === 'updated')) receipts.set(clientId, r)
      } catch { /* A damaged receipt never authorizes a configuration edit. */ }
    }
    for (const id of session.keys()) if (!receipts.has(id)) session.delete(id)
  }

  function tools() {
    let installed: string[] = []
    try {
      installed = runScan({ json: true, env: deps.env, home: deps.homedir }).harnesses
        .filter(row => row.status === 'configured' || row.status === 'detected-unconfigured').map(row => row.id)
    } catch { /* Detection is optional. All catalog entries are still available. */ }
    return { installed, windows, cli: cliCommand(windows) }
  }

  /** `former`: as a release before 0.9.0 wrote it, to recognize its files. */
  function recipe(scope: GatewaySelection, r: Receipt, former = false) {
    const { harnessId: id, model } = scope, row = getHarness(id)!, wire = wireOf[scope.wire]
    const env = tokenVariable(id)
    const flags: Flags = { wire, model, port: String(r.port), 'token-env': env }
    if (row.shells.length) flags.shell = windows ? 'pwsh' : 'sh'
    const told = former ? formerLimits(id, wire, r.maxOutputTokens) : { window: takesContextWindow(id), output: takesOutputLimit(id, wire) }
    if (r.contextWindow && told.window) flags['context-window'] = String(r.contextWindow)
    if (r.maxOutputTokens && told.output) flags['max-output-tokens'] = String(r.maxOutputTokens)
    if (r.images && !former) flags.images = true
    const settings = settingsFor(row, flags, 'en')
    return { row, env, flags, settings }
  }

  function connection(scope: GatewaySelection, r: Receipt, former = false) {
    const { row, env, settings } = recipe(scope, r, former)
    if (!row.patch && !row.shells.length) throw Error('MANUAL')
    return { env, windows, ...launcher(dir, deps, windows, row, settings) }
  }

  function list(grants: GatewayGrants) {
    return grants.list().filter(c => !creating.has(c.clientId)).map(c => {
      const receipt = receipts.get(c.clientId)
      if (receipt && isRetiredGemini(c)) return { ...c, removalOnly: true }
      if (receipt) try {
        const { launch, env } = connection(c, receipt)
        const elsewhere = c.harnessId === 'hermes' ? named(c.harnessId) : []
        return { ...c, connection: { launch, env, windows, changed: changed.has(c.clientId), updateFailed: updateFailed.has(c.clientId),
          ...(elsewhere.length && { elsewhere }) } }
      } catch {}
      return c
    })
  }

  /** Read anew each time, so the sentence goes once the user takes these settings out. */
  function named(id: WritableClient) {
    try { return hermesElsewhere(readFileSync(configTarget(id, deps).file, 'utf8')) } catch { return [] }
  }

  const display = (id: string) => {
    const t = configTarget(id as WritableClient, deps)
    return '~/' + relative(t.directories[0]!, t.file).split(sep).join('/')
  }

  async function rendered(c: GatewaySelection, r: Receipt, former = false) {
    const { extra } = connection(c, r, former), { row, settings } = recipe(c, r, former)
    return { extra, settings, patch: hasEntry(r) ? (await (await cli).plan(row, settings)).patch : undefined }
  }

  /** Connected before its model was known to take pictures. Once told, a tool stays told: without such an account the gateway explains. */
  const blind = (c: GatewayClientSummary, sees: (model: string) => boolean) =>
    !isRetiredGemini(c) && receipts.has(c.clientId) && !receipts.get(c.clientId)!.images && !creating.has(c.clientId) && !busy.has(c.harnessId)
      && !upgrading.has(c.clientId) && !changed.has(c.clientId) && !updateFailed.has(c.clientId) && sees(c.model)

  async function refresh(grants: GatewayGrants, running: () => boolean, sees: (model: string) => boolean = () => false, only?: ReadonlySet<string>) {
    for (const c of grants.list()) {
      const { clientId, harnessId } = c, r = receipts.get(clientId)
      if (!running()) return
      if (!r || isRetiredGemini(c) || creating.has(clientId) || upgrading.has(clientId) || (only && !only.has(clientId))) continue
      const was = r.images, flip = blind(c, sees)
      const work = (async () => {
        const active = () => running() && receipts.get(clientId) === r && !busy.has(harnessId)
        let kept = false
        if (flip) r.images = true
        try {
          const { extra, settings, patch } = await rendered(c, r)
          const id = harnessId as WritableClient
          const previous = id === 'cline' && r.target !== display(id) ? configTarget(id, deps, true) : undefined
          if (previous && (!r.owned || r.target !== previous.display)) throw Error('CONFIG_CHANGED')
          if (hasEntry(r) && (!patch || (!previous && r.target !== display(id)))) throw Error('CONFIG_CHANGED')
          const former = hasEntry(r) && !r.mainDigest || extra && !r.extraDigest ? await rendered(c, r, true) : undefined
          const priorBeside = extra?.beside && !r.besideDigest
            ? (was === r.images ? extra.beside : (await rendered(c, { ...r, images: was })).extra?.beside)
            : undefined
          if (!active()) return
          const main = patch ? { id, settings, target: configTarget(id, deps), patch, previous } : undefined
          const result = await upgrade(file(clientId), r, main, extra, {
            async beforePublish() {
              await deps.beforePublish?.()
              if (!active()) throw Error('GATEWAY_OFF')
            },
          }, former, priorBeside)
          kept = result !== 'changed'
          if (active() && !kept) changed.add(clientId)
        } catch (e) {
          if (!active()) return
          const code = publicCode(e, (e as Error).message)
          if (['CONFIG_CHANGED', 'CONFIG_INVALID', 'CONFIG_CONFLICT'].includes(code)) changed.add(clientId)
          else updateFailed.add(clientId)
        } finally { if (!kept) r.images = was }
      })()
      upgrading.set(clientId, work)
      try { await work } finally { if (upgrading.get(clientId) === work) upgrading.delete(clientId) }
    }
  }

  async function inspect(scope: GatewaySelection, r: Receipt) {
    const { row, flags, env, settings } = recipe(scope, r)
    if (!row.patch) return { action: 'launch' as const, env }
    const target = display(row.id)
    const result = await init(row.id, { ...flags, write: true, 'dry-run': true }, 'en', deps, await cli)
    if (!result.ok) return { ...failed(result.error), target }
    const rawAction = result.write?.action ?? 'unchanged'
    if (rawAction !== 'created' && rawAction !== 'updated' && rawAction !== 'unchanged') return failed()
    let action: 'created' | 'updated' | 'unchanged' = rawAction
    const paths = Array.isArray(result.write?.paths) && result.write.paths.length ? result.write.paths : undefined
    let settingsTarget: string | undefined
    if (row.id === 'copilot-byok') {
      const mainTarget = configTarget(row.id as WritableClient, deps)
      const plannedPatch = (await (await cli).plan(row, settings)).patch
      if (!plannedPatch) return failed()
      const mainPlan = planPatch(snapshot(mainTarget).bytes, row.id, plannedPatch, settings)
      if (mainPlan.status !== 'created' && mainPlan.status !== 'updated' && mainPlan.status !== 'unchanged') return failed()
      // Main file action must never inherit settings.json's 'created' state, or disconnect would delete pre-existing user models.
      action = mainPlan.status
      const vsTarget = vscodeSettingsTarget(mainTarget, (deps as Dependencies).platform)
      const vsPlan = planVscodeByokEnable(snapshot(vsTarget).bytes)
      if (vsPlan.status !== 'unchanged') settingsTarget = target.replace(/[^/]+$/, 'settings.json')
    }
    return { action, target, env, ...(paths && { paths }), ...(settingsTarget && { settingsTarget }) } as const
  }

  function eligible(scope: GatewaySelection, models: readonly GatewayModelSummary[]) {
    const model = models.find(m => m.id === scope.model && m.wires.includes(scope.wire))
    if (!model) throw Error('NO_ELIGIBLE_MODEL')
    return model
  }

  async function preview(scope: GatewaySelection, port: number, models: readonly GatewayModelSummary[], grants: GatewayGrants) {
    const { contextWindow, maxOutputTokens, images } = eligible(scope, models)
    const id = scope.harnessId
    const receipt: Receipt = { port, contextWindow, maxOutputTokens, images, owned: false }
    if (busy.has(id) || grants.list().some(c => c.harnessId === id && receipts.has(c.clientId))) return failed('CONNECTED')
    try {
      const { extra } = connection(scope, receipt)
      if (extra) {
        if (extraState(extra) !== 'absent') return { ...failed('CONFIG_CONFLICT'), target: extra.target.display }
        if (extra.beside && besideState(extra) !== 'absent') return { ...failed('CONFIG_CONFLICT'), target: extra.beside.target.display }
        receipt.extra = extra.target.display
        Object.assign(receipt, written(extra))
      }
      const result = await inspect(scope, receipt)
      if ('error' in result) return result
      if (windows) {
        try { if (await userEnv.read(result.env)) return failed('ENV_CONFLICT') } catch { return failed('ENV_FAILED') }
      }
      const plan: GatewayPreview = { ...result, windows, ticket: randomUUID(), ...(extra && { extra: extra.target.display }) }
      receipt.target = plan.target
      receipt.created = plan.action === 'created'
      receipt.owned = plan.action === 'created' || plan.action === 'updated'
      pending.set(id, { ...scope, ...plan, receipt })
      return { ok: true, ...plan }
    } catch (e) { return failed(publicCode(e, 'CONFIG_UNSAFE')) }
  }

  async function remember(clientId: string, env: string, token: string, old = '') {
    if (windows) await userEnv.replace(env, old, token)
    else session.set(clientId, token)
    return { ok: true, clientId, ...(windows ? {} : { setup: ' export ' + env + "='" + token + "'" }) }
  }

  async function clearEnv(env: string, digest: string, previous?: string) {
    if (!windows) return true
    try {
      const value = await userEnv.read(env)
      if (!value) return true
      const found = createHash('sha256').update(value, 'ascii').digest('hex')
      if (found !== digest && found !== previous) return false
      await userEnv.replace(env, value, '')
      return true
    } catch { return false }
  }

  function forget(id: string) {
    session.delete(id)
    changed.delete(id)
    updateFailed.delete(id)
    if (receipts.delete(id)) try { unlinkSync(file(id)) } catch { /* Stale receipts have no grant. */ }
  }

  async function connect(ticket: string, gateway: Gateway, grants: GatewayGrants, models: () => readonly GatewayModelSummary[],
    active: () => boolean, revoke: (id: string) => boolean) {
    const plan = [...pending.values()].find(p => p.ticket === ticket)
    if (!plan) return failed('CONFIG_CHANGED')
    const { harnessId: id, receipt, env } = plan
    pending.delete(id)
    if (busy.has(id) || grants.list().some(c => c.harnessId === id && receipts.has(c.clientId))) return failed('CONNECTED')
    busy.add(id)
    let installed: ReturnType<typeof launcher>['extra']
    let issued: { clientId: string; token: string } | undefined, reason = 'CONFIG_CHANGED', published = false
    try {
      const now = await inspect(plan, receipt)
      if ('error' in now) return now
      const sameTarget = ('target' in now ? now.target : undefined) === plan.target
      const samePaths = JSON.stringify(('paths' in now ? now.paths : undefined) ?? []) === JSON.stringify(plan.paths ?? [])
      // Allow connect when a previewed settings.json edit is no longer needed (user enabled it), but reject newly needed unpreviewed edits.
      const extraSettings = !plan.settingsTarget && 'settingsTarget' in now && now.settingsTarget !== undefined
      if (now.action !== plan.action || !sameTarget || !samePaths || extraSettings || gateway.port !== receipt.port) return failed(reason)
      const model = eligible(plan, models())
      if (!active() || model.contextWindow !== receipt.contextWindow || model.maxOutputTokens !== receipt.maxOutputTokens) return failed(reason)
      reason = 'STORE_ERROR'
      issued = grants.create(plan, gateway.issueToken)
      creating.add(issued.clientId)
      writeDurableFile(file(issued.clientId), JSON.stringify(receipt))
      receipts.set(issued.clientId, receipt)
      reason = 'ENV_FAILED'
      const made = await remember(issued.clientId, env, issued.token)
      reason = 'CONFIG_CHANGED'
      if (!active() || !grants.get(made.clientId)) throw Error(reason)
      const { extra } = connection(plan, receipt)
      if (extra) {
        if (extra.target.display !== receipt.extra || contentDigest(extra.body) !== receipt.extraDigest ||
            extraState(extra) !== 'absent' || (extra.beside && besideState(extra) !== 'absent')) throw Error(reason)
        installExtra(extra)
        installed = extra
      }
      if (receipt.owned || plan.settingsTarget) {
        reason = 'WRITE_FAILED'
        const { flags, settings } = recipe(plan, receipt)
        const result = await init(id, { ...flags, write: true }, 'en', { ...deps,
          onPlannedWrite(bytes, edit) {
            // Saving the user environment may take time. Recheck the writer's actual plan before touching either file.
            if (edit.action !== plan.action || (edit.byokSetting && !plan.settingsTarget) ||
              JSON.stringify(edit.paths) !== JSON.stringify(plan.paths ?? [])) throw new CliError('CONFIG_CHANGED')
            if (id === 'copilot-byok' && edit.action === 'created') receipt.byokListCreated = true
            if (receipt.owned) {
              const config = entry(id as WritableClient, settings, bytes, edit.jsonAdded)
              receipt.mainDigest = config.digest
              if (config.jsonScope) {
                receipt.jsonScope = config.jsonScope
                if (id === 'nanobot' && edit.paths.length === 1) receipt.owned = false
              }
              if (receipt.created) receipt.createdDigest = contentDigest(bytes)
            }
            if (edit.byokSetting) receipt.byokSetting = edit.byokSetting
            if (edit.byokBlank) receipt.byokBlank = true
            saveReceipt(file(made.clientId), receipt)
          },
          async beforePublish() {
            await deps.beforePublish?.()
            if (!active() || !grants.get(made.clientId)) throw Error('GATEWAY_OFF')
          },
        }, await cli)
        published = !!result.write?.published
        if (!result.ok) { reason = result.error ?? reason; throw Error(reason) }
        if (hasEntry(receipt) && !receipt.mainDigest) throw Error('CONFIG_CHANGED')
      }
      return made
    } catch (e) {
      if (!issued) return failed(publicCode(e, reason))
      if (grants.get(issued.clientId) && !revoke(issued.clientId)) return failed('REVOKE_FAILED')
      forget(issued.clientId)
      const extraLeft = installed ? removeExtra(installed) : undefined
      const envLeft = !await clearEnv(env, createHash('sha256').update(issued.token, 'ascii').digest('hex'))
      return { ...failed(reason), envLeft, configLeft: published, ...(extraLeft && { extraLeft }) }
    } finally {
      if (issued) creating.delete(issued.clientId)
      busy.delete(id)
    }
  }

  function cancelPending(gateway: Gateway) {
    pending.clear()
    for (const id of creating) gateway.revokeToken(id)
  }

  async function rotate(client: GatewayClientSummary & {digest: string}, gateway: Gateway, grants: GatewayGrants,
    revoke: (id: string) => boolean) {
    const { clientId, harnessId } = client, env = tokenVariable(harnessId)
    if (busy.has(harnessId) || rotations.has(clientId)) return failed('CONNECTED')
    const lock: { previous: string; saving?: Promise<unknown> } = { previous: client.digest }
    rotations.set(clientId, lock)
    try {
      const old = windows ? await userEnv.read(env) : ''
      if (grants.get(clientId) !== client || !receipts.has(clientId)) return failed('ROTATE_FAILED')
      if (old && grants.issuer.verify('Bearer ' + old) !== clientId) return failed('ENV_CONFLICT')
      const token = gateway.issueToken(clientId)
      const replacement = grants.get(clientId)!
      try {
        const saving = remember(clientId, env, token, old)
        lock.saving = saving
        const result = await saving
        return grants.get(clientId) === replacement ? result : failed('ROTATE_FAILED')
      } catch {
        if (!grants.get(clientId)) return failed('ROTATE_FAILED')
        const result = await disconnect(replacement, revoke, true)
        return { ...result, ok: false, error: 'ROTATE_FAILED' }
      }
    } catch { return failed('ROTATE_FAILED') }
    finally { rotations.delete(clientId) }
  }

  async function check(c: GatewayClientSummary, grants: GatewayGrants, port: number) {
    await upgrading.get(c.clientId)?.catch(() => {})
    const r = receipts.get(c.clientId)
    if (!r || port !== r.port) return failed('CONFIG_CHANGED')
    try {
      const { row, env, settings } = recipe(c, r)
      const { extra } = connection(c, r)
      if (extra?.target.display !== r.extra || (extra && !['ours', 'grown'].includes(extraState(extra, r))) ||
          (extra?.beside && besideState(extra, r) === 'changed') ||
          (hasEntry(r) && (!r.mainDigest || r.target !== display(row.id)))) {
        changed.add(c.clientId)
        return failed('CONFIG_CHANGED')
      }
      const token = windows ? await userEnv.read(env) : session.get(c.clientId) ?? deps.env?.[env] ?? process.env[env]
      if (!token || grants.issuer.verify('Bearer ' + token) !== c.clientId) return failed('TOKEN_MISSING')
      const verifyEntry = (bytes: Buffer) => {
        // A release that only understood the complete entry may have left an older removal scope.
        const actual = entry(row.id as WritableClient, settings, bytes, r.jsonScope?.added)
        return actual.digest === r.mainDigest && (!r.jsonScope || actual.jsonScope?.digest === r.jsonScope.digest)
      }
      const local = await doctor(row, settings, false, { ...deps, ...(hasEntry(r) && { verifyEntry }),
        env: { ...deps.env ?? process.env, [env]: token } }, await cli)
      if (!local.ok) {
        if (local.error?.startsWith('CONFIG_')) changed.add(c.clientId)
        return failed(local.error)
      }
      changed.delete(c.clientId)
      const probe = await runStatus({ port, token, tokenEnvVar: env, json: true, probeWires: true })
      return probe.ok ? { ok: true } : failed(probe.error)
    } catch { return failed('CHECK_FAILED') }
  }

  // An unchanged match at connect time may since have been removed outside Smart Flash.
  function reusedEntry(c: GatewayClientSummary, r: Receipt) {
    if (hasEntry(r) || !r.target || isRetiredGemini(c)) return false
    try {
      const { row, settings } = recipe(c, r), id = row.id as WritableClient
      if (display(id) !== r.target) return false
      const { bytes } = snapshot(configTarget(id, deps))
      if (!bytes) return false
      entry(id, settings, bytes)
      return true
    } catch { return false } // An unreadable entry cannot be reported as present.
  }

  async function disconnect(c: GatewayClientSummary & { digest: string }, revoke: (id: string) => boolean, remove: boolean) {
    const { clientId, harnessId: id } = c, r = receipts.get(clientId)
    if (!r || !revoke(clientId)) return failed('REVOKE_FAILED')
    const rotation = rotations.get(clientId), pendingUpgrade = upgrading.get(clientId)
    busy.add(id)
    let configLeft = false, extraLeft: string | undefined, envLeft = false
    // Revocation is synchronous. Any in-flight rotation or config upgrade must settle before we inspect or remove files.
    await rotation?.saving?.catch(() => {})
    await pendingUpgrade?.catch(() => {})
    forget(clientId)
    // Retired Gemini entries are removal-only. Never render it again or switch its protocol.
    const legacy = isRetiredGemini(c)
    if (r.extra) {
      try {
        if (legacy && !r.extraDigest) throw Error('CONFIG_CHANGED')
        const extra = legacy ? { target: startTarget(dir, id, windows ? '.cmd' : ''), body: '', executable: !windows }
          : connection(c, r).extra
        if (extra?.target.display !== r.extra) throw Error('CONFIG_CHANGED')
        extraLeft = await removeStart(extra!, r, deps)
      } catch {
        const beside = r.besideDigest && lstatSync(join(dir, r.extra + '.json'), { throwIfNoEntry: false }) ? r.extra + '.json' : undefined
        extraLeft = beside ? r.extra + ', ' + beside : r.extra
      }
    }
    let leftTarget = r.target
    const configKept = remove && reusedEntry(c, r)
    try {
      if (remove && hasEntry(r)) {
        if (display(id) !== r.target) throw Error('CONFIG_CHANGED')
        const target = configTarget(id as WritableClient, deps)
        const settings = legacy ? { port: r.port, model: c.model, tokenEnvVar: tokenVariable(id), wire: 'gemini' as const, lang: 'en' as const }
          : recipe(c, r).settings
        await removeEntry(id as WritableClient, settings, target, r, deps)
      } else if (remove && id === 'copilot-byok' && r.byokSetting) {
        if (display(id) !== r.target) throw Error('CONFIG_CHANGED')
        await removeByokSetting(configTarget(id as WritableClient, deps), r, deps)
      }
    } catch (err) {
      configLeft = true
      if (err && typeof err === 'object' && 'target' in err && typeof err.target === 'string') leftTarget = err.target
    }
    finally {
      envLeft = !await clearEnv(tokenVariable(id), c.digest, rotation?.previous)
      busy.delete(id)
    }
    return { ok: !configLeft && !envLeft && !extraLeft, revoked: true, configLeft, envLeft,
      ...(configKept && !configLeft && { configKept: true }),
      ...(extraLeft && { extraLeft }), ...(leftTarget && { target: leftTarget }), env: tokenVariable(id) }
  }
  return { tools, list, restore, refresh, cancelPending,
    blind: (grants: GatewayGrants, sees: (model: string) => boolean) => new Set(grants.list().filter(c => blind(c, sees)).map(c => c.clientId)),
    preview, connect, check, disconnect, rotate, managed: (id: string) => receipts.has(id) }
}
