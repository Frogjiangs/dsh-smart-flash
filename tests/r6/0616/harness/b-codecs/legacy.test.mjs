import { describe, it } from 'node:test'
import { registerCodecs } from '../../../0615/t3-harness/codecs.cases.mjs'

registerCodecs(describe, it)
