import { test } from 'node:test'
import { registerCore } from '../../../0615/t3-harness/gateway-core.cases.mjs'
import { registerGateway } from '../../../0615/t3-harness/gateway-server.cases.mjs'

registerCore(test)
registerGateway(test)
