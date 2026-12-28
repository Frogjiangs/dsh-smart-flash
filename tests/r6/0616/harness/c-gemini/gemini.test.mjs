import { test } from 'node:test'
import { registerDecode, registerEncode } from './gemini.cases.mjs'
import { registerGeminiCli } from './gemini-cli.cases.mjs'

registerDecode(test)
registerEncode(test)
registerGeminiCli(test)
