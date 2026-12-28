import {
  createFullGatewayOptions, createGeminiStreamEncoder, decodeGeminiCountInput, decodeGeminiRequest,
  gemini, type GeminiTurn, type GeminiStreamEncoder, type FullGatewayCodecs,
} from '../../../../../subscription/harness/index.mjs'

const codecs: FullGatewayCodecs = { ...createFullGatewayOptions().codecs, gemini }
export const options = createFullGatewayOptions(codecs, { listModels: () => [
  { id: 'local', capabilities: { wires: ['gemini'], toolWires: ['gemini'] } },
] })
export const decode: (body: unknown) => GeminiTurn = decodeGeminiRequest
export const count: typeof gemini.decodeGeminiCountInput = decodeGeminiCountInput
export const stream: GeminiStreamEncoder = createGeminiStreamEncoder({ framing: 'sse' })
