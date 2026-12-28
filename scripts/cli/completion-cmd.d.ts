export type CompletionShell = 'bash' | 'zsh' | 'pwsh' | 'fish'
interface CompletionRow { id: string, aliases: readonly string[] }
export function runCompletion(shell: string | undefined, lang?: 'en' | 'zh',
  rows?: readonly CompletionRow[], profiles?: readonly (CompletionRow & { providerIds: readonly string[] })[]):
  | { ok: true, text: string }
  | { ok: false, error: 'UNKNOWN_SHELL', text: string }
