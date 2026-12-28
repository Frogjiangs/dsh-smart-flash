import { registerIngress } from './ingress.cases.mjs'
import { registerCount } from './count.cases.mjs'
import { registerGemini } from './gemini.cases.mjs'

export function registerProtocol(test) {
  registerIngress(test)
  registerCount(test)
  registerGemini(test)
}
