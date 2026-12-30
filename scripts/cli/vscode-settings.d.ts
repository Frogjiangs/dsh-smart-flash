import type { ConfigTarget } from './contracts.js'

export declare const BYOK_SETTING_KEY: 'chat.agentHost.byokModels.enabled'
export declare function vscodeSettingsTarget(copilotTarget: ConfigTarget, platform?: NodeJS.Platform): ConfigTarget
export declare function planVscodeByokEnable(original: Buffer | undefined): {
  status: 'created' | 'updated' | 'unchanged'
  bytes: Buffer
  blank?: true
}
export declare function planVscodeByokDisable(original: Buffer | undefined, deleteIfOnly?: boolean, blank?: boolean): {
  status: 'absent' | 'removed' | 'deleted'
  nextBytes: Buffer | undefined
  changed: boolean
}
