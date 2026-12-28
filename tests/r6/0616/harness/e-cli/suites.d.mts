import type { test } from 'vitest'

export function registerCommands(register: typeof test): void
export function registerFiles(register: typeof test): void
export function registerDoctor(register: typeof test): void
export function registerSyntax(register: typeof test): void
