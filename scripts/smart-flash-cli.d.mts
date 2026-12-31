import type { CliResult, Dependencies } from './cli/contracts.js'
import type { Gateway, GatewayEngine, GatewayOptions } from '../subscription/harness/gateway-types.js'
import type { QuotaProbeOptions, QuotaProbeResult } from '../subscription/quota-probe.mjs'
import type { FormattedQuotaProbe } from '../subscription/probe-format-i18n.mjs'

interface Owner {
  engine: GatewayEngine
  listModels: NonNullable<GatewayOptions['listModels']>
}

interface CommandDependencies extends Dependencies {
  signal?: AbortSignal
  runQuotaReadProbe?(options: QuotaProbeOptions): Promise<QuotaProbeResult>
  owner?: Owner & {
    onGateway(gateway: Gateway, preview: {
      host: '127.0.0.1'; port: number; tokenEnvVar: string; poolDb?: string; dryRun: boolean
    }): void | Promise<void>
  }
}

/** Help and argument errors can return before the probe formatter runs. */
export function runCli(args: ['probe', ...string[]], deps?: CommandDependencies): Promise<CliResult & Partial<FormattedQuotaProbe>>
/** JSON forms of read-only commands can omit display text. */
export function runCli(args: string[], deps?: CommandDependencies): Promise<Omit<CliResult, 'text'> & { text?: string }>
export function openOwnerGateway(owner: Owner, port: number): Promise<Gateway>
