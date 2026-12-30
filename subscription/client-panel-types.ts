/** 面板及子页面共用的类型。 */
import type { MouseEvent } from 'react'
import type { CompactionPreset, LimitMode, LivePick, LiveRoute } from './contracts.ts'
import type { Saves } from './client-cells.tsx'
import type { Busy, Failure, LiveViewExt, ModelInfo, RouteMeterDiagnosis } from './client-live.tsx'
import type { SharePolicyInput } from './client-share.tsx'

export type Page = 'main' | 'endpoints'
export type ManageTarget = 'total-limit' | 'share' | 'background' | { group: string }
export type OpenManage = (target: ManageTarget | undefined, event: MouseEvent<HTMLButtonElement>) => void
export type ReceiptFilter = 'all' | 'main' | 'issues'
/** 只记住本次打开面板时的主页，关闭或切换会话即丢弃。 */
export interface HomePosition {
  top: number
  details: string[]
  filter: ReceiptFilter
  more: boolean
  allowance?: { amount: string; includeAux: boolean }
}
export type Note = { tone: 'ok' | 'error'; text: string } | null

export interface PanelProps {
  sessionOnly?: boolean
  view: LiveViewExt | undefined
  viewAt: number
  error: string
  busy: Busy
  refreshing: boolean
  pendingPick: LivePick | undefined
  failure: Failure
  model: ModelInfo
  page: Page
  setPage: (page: Page) => void
  saves: Saves
  note: Note
  setNote: (note: Note) => void
  limitNote?: Note
  onPick: (pick: LivePick) => void
  onUseModel?: () => Promise<boolean>
  onRefresh: () => void
  onRebuild?: () => void
  onRetry: () => void
  gateway?: import('./gateway-contract.ts').GatewayCall
  update?: (command: import('./update-contract.ts').UpdateAction) => Promise<unknown>
  /** The model was just chosen, and DSH's new default for new sessions has not been read back yet. */
  settling?: boolean
  onSetLimitMode?: (groupId: string, mode: LimitMode, limit?: number) => void
  onSetTotalLimit?: (limit: number | null) => void
  onSetKeepAwake?: (enabled: boolean) => void
  onSetGoalResume?: (on: boolean) => void
  onSetKeepWarm?: (on: boolean) => void
  onSetCompactionPreset?: (preset: CompactionPreset) => void
  onSetModel?: (id: string, on: boolean) => void
  onSetSharePolicy?: (policy: SharePolicyInput) => void
  shareError?: string
  onSetOfficial?: (on: boolean, id?: string) => void
  officialError?: string
  onClearOfficialError?: () => void
  /** 官方开关点了、还没保存完时先显示的状态。 */
  officialPending?: boolean
  onFill?: (providerId: string) => void
  draftHost?: { ready: () => boolean; open: (prompt: string) => Promise<boolean> }
  onAckDiffs?: (fingerprints?: string[]) => void
  onOpenSettings?: () => boolean | Promise<boolean>
  /** 宿主接管焦点时，不把它移回输入栏。普通关闭仍还原焦点。 */
  onSettingsOpened?: () => void
  waitingSuppressed?: boolean
  onClose: () => void
}

export type Diags = Record<LiveRoute, RouteMeterDiagnosis>
