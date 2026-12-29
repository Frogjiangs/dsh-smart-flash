import type { GatewayCapabilities, GatewayWire, ModelCapabilities, ModelDescriptor, ModelList } from './gateway-types.js'

export interface PublicModel {
  id: string
  object: 'model'
  created: number
  owned_by: 'smart-flash'
  context_window?: number
  input_modalities?: readonly ('text' | 'image')[]
  architecture?: { input_modalities: readonly ('text' | 'image')[] }
  max_output_tokens?: number
  capabilities?: ModelCapabilities & { wires: GatewayWire[], toolWires: GatewayWire[] }
}
export interface CatalogEntry {
  row: ModelDescriptor
  wires: GatewayWire[]
  model: PublicModel
}
export function createGatewayCatalog(rows: ModelList, mounted: GatewayCapabilities): Map<string, CatalogEntry>
