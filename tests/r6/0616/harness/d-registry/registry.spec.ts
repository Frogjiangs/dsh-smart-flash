import { test } from 'vitest'
import { registerRegistry } from './registry.cases.mjs'
import { registerRecipes } from './recipes.cases.mjs'

registerRegistry(test)
registerRecipes(test)
