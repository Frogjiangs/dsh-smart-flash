import * as chat from './openai-chat.mjs'
import * as responses from './openai-responses.mjs'
import * as messages from './anthropic-messages.mjs'
import { decodeText, createTextEncoder } from './text-codecs.mjs'

const wires = ['chat', 'responses', 'messages']

function fullCodec(wire, mod) {
  const name = wire[0].toUpperCase() + wire.slice(1)
  const decode = mod?.['decode' + name + 'Request']
  const encode = mod?.['create' + name + 'StreamEncoder']
  if (typeof decode !== 'function' || typeof encode !== 'function') {
    throw new TypeError('Missing or invalid ' + wire + ' codec')
  }
  return { decode, encode }
}

const bundled = Object.freeze({ chat, responses, messages })

// Keep the original explicit injection form for hosts with their own complete codec set.
export function createFullGatewayOptions(config = {}, options) {
  if (arguments.length > 1 || Object.hasOwn(config, 'gemini') || wires.some(wire => Object.hasOwn(config, wire))) {
    for (const wire of wires) fullCodec(wire, config[wire])
    if (config.gemini !== undefined) fullCodec('gemini', config.gemini)
    return { ...options, mode: 'full', codecs: Object.freeze({ ...config }) }
  }
  return { ...config, mode: 'full', codecs: bundled }
}

export function mountCodecs(codecs, mode) {
  if (mode !== undefined && mode !== 'full' && mode !== 'text-only') throw new TypeError('Invalid codec mode')
  const protocols = {}, toolWires = []
  for (const wire of wires) {
    if (mode === 'full' || codecs[wire] !== undefined) {
      if (mode === 'text-only') throw new TypeError('Text-only mode cannot mount external codecs')
      protocols[wire] = fullCodec(wire, codecs[wire])
      toolWires.push(wire)
    } else {
      protocols[wire] = {
        decode: (body, context) => decodeText(wire, body, context),
        encode: options => createTextEncoder(wire, options),
      }
    }
  }
  const toolsSupported = toolWires.length === wires.length
  if (codecs.gemini !== undefined) {
    if (mode === 'text-only') throw new TypeError('Text-only mode cannot mount external codecs')
    protocols.gemini = fullCodec('gemini', codecs.gemini)
    toolWires.push('gemini')
  }
  const capabilities = Object.freeze({ toolsSupported, toolWires: Object.freeze(toolWires) })
  return { protocols, capabilities }
}

export function decodeHeaders(wire, incoming) {
  const headers = {}
  if (wire === 'messages') {
    for (const key of ['anthropic-version', 'anthropic-beta']) {
      if (incoming[key] !== undefined) headers[key] = incoming[key]
    }
  }
  return headers
}
