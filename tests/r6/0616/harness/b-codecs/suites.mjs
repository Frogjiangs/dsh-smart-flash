import { registerControls } from './controls.cases.mjs'
import { registerHistory } from './history.cases.mjs'
import { registerStreams } from './streams.cases.mjs'
import { registerClients } from './clients.cases.mjs'

export function registerCodecs(test) {
  registerControls(test)
  registerHistory(test)
  registerStreams(test)
  registerClients(test)
}
