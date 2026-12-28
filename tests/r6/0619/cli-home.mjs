// HOME alone does not isolate os.userInfo().homedir on Unix. Keep the real CLI process
// (including its permission checks) inside the same temporary account as its test files.
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
const original = os.userInfo
os.userInfo = options => ({ ...original(options), homedir: process.env.HOME })
syncBuiltinESMExports()
