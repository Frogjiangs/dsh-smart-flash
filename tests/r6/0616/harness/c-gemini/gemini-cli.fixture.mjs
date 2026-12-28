// Synthetic REST requests after SDK conversion. The path and query select the model and framing.
export const model = 'gemini-local'
export const path = '/v1beta/models/' + model + ':streamGenerateContent?alt=sse'
const prompt = { role: 'user', parts: [{ text: 'Which branch is checked out?' }] }
const systemInstruction = { role: 'user', parts: [{ text: 'Use the local repository tool.' }] }
const tools = [{ functionDeclarations: [{
  name: 'read_branch', description: 'Read the current branch',
  parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } }, required: ['path'] },
}] }]
const toolConfig = { functionCallingConfig: { mode: 'AUTO' } }
const generationConfig = { candidateCount: 1, maxOutputTokens: 128, temperature: 0, thinkingConfig: { includeThoughts: true } }
const settings = { systemInstruction, tools, toolConfig, generationConfig }
const id = 'call_branch_1', name = 'read_branch', args = { path: '.' }
const call = { functionCall: { id, name, args } }
const response = { functionResponse: { id, name, response: { output: 'main' } } }
const usageMetadata = { promptTokenCount: 16, cachedContentTokenCount: 4, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 23 }

export const first = {
  body: { ...settings, contents: [prompt] },
  events: [
    { kind: 'start', id: 'turn-1' },
    { kind: 'usage', usage: { input: 10, cacheRead: 4, cacheWrite: 2 } },
    { kind: 'open', index: 0, block: { kind: 'call', id, name, value: {} } },
    { kind: 'delta', index: 0, field: 'args', data: '{"path":' },
    { kind: 'delta', index: 0, field: 'args', data: '"."}' },
    { kind: 'close', index: 0 },
    { kind: 'usage', usage: { output: 7, reasoning: 2 } },
    { kind: 'finish', reason: 'tool' },
  ],
  chunks: [
    { candidates: [{ index: 0, content: { role: 'model', parts: [call] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata },
  ],
}

export const second = {
  body: { ...settings, contents: [prompt, { role: 'model', parts: [call] }, { role: 'user', parts: [response] }] },
  events: [
    { kind: 'start', id: 'turn-2' },
    { kind: 'open', index: 0, block: { kind: 'text', value: 'On ' } },
    { kind: 'delta', index: 0, field: 'text', data: 'main.' },
    { kind: 'usage', usage: { input: 20, output: 2 } },
    { kind: 'finish', reason: 'stop' },
  ],
  chunks: [
    { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'On ' }] } }] },
    { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'main.' }] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2, totalTokenCount: 22 } },
  ],
}
