import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../../../../../scripts/smart-flash-cli.mjs'

export const token = 'Z'.repeat(43)
export const secret = 'private-fixture-值'
export const run = async (args, deps) => {
  const result = await runCli(args, deps)
  assert.ok(!JSON.stringify(result).includes(token) && !JSON.stringify(result).includes(secret), 'unexpected secret in output')
  return result
}

export async function home(fn) {
  const homedir = mkdtempSync(join(tmpdir(), 'smart-flash-cli-'))
  const env = { SMART_FLASH_TOKEN: token }
  try { await fn({ homedir, env }) }
  finally { rmSync(homedir, { recursive: true, force: true }) }
}
