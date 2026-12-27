# Contributing to Smart Flash

Thanks for your interest in contributing to Smart Flash (`@personal/dsh-smart-flash`), a multi-account subscription routing plugin for DeepSeek Harness (DSH) Desktop `0.3.x` and `0.4.x`.

This guide covers repository layout, architectural invariants, bilingual UI updates, and local verification. For security vulnerabilities or unexpected billing charges, see [SECURITY.md](./SECURITY.md) instead of opening a public issue or PR.

## Prerequisites & Setup

- **Node.js**: Node 22+ for local checks and CI (see `package.json` `engines.node` and `engines.dsh` for desktop runtime targets: `^0.3.0-rc.2 || ^0.4.0-rc.1`).
- **Package manager**: `pnpm` (`packageManager` in `package.json`).
- **DSH host packages**: `@deepseek-ai/dsh-*` and `@deepseek-ai/cordis` peer and dev dependencies are supplied by a DSH host workspace or a configured npm registry. If you are developing inside a DSH workspace or against a private registry, configure your workspace/registry before installing:

```bash
pnpm install
```

Note that `pnpm-workspace.yaml` explicitly disables native lifecycle build scripts (`allowBuilds`) for packages such as `esbuild`, `koffi`, and `protobufjs`.

## Project Layout

```text
.
├── src/                        # Core endpoint contracts, SQLite endpoint store, and remote RPC layer
│   ├── client/                 # Client-side remote transport helpers
│   ├── contracts.ts
│   ├── endpoint-store.ts
│   ├── endpoints.ts
│   └── remote.ts
├── subscription/               # Routing engine, scheduler, send gate, billing policy, and cockpit UI
│   ├── profiles/               # Declarative provider profiles (OpenCode Go, Ollama Cloud, Qwen Token Plan)
│   │                           # and custom host matchers (Command Code, Synthetic)
│   ├── quota-adapters/         # Provider quota readers and SSRF guards
│   ├── storage/                # Local JSON/WAL persistence helpers
│   ├── index.ts                # Host plugin composition root (server entry)
│   ├── client.tsx              # Desktop panel & settings entry (client entry)
│   ├── client-i18n.ts          # Bilingual EN / 中文 locale store and React hook
│   ├── client-i18n-map.ts      # Pure server-text ZH -> EN mapper (zero internal imports)
│   └── ...                     # Routing (choose.ts), queue/seats (lines.ts), health (line-health.ts),
│                               # streaming & watchdogs (step.ts, send.ts), dual send gate (send-gate.ts),
│                               # official billing locks (host-providers.ts, account-line.ts),
│                               # and read-only bridge projection (bridge-port.ts)
├── tests/                      # Vitest test suites (tests/**/*.spec.ts and tests/**/*.spec.tsx)
│   └── r6/
│       ├── nextgen-lock/       # Static & runtime invariant locks (DAG, file size, billing, UI)
│       ├── official-balance/   # Official-balance lock and Pay Never contract tests
│       └── ...
├── scripts/                    # Helper utilities (e.g. DSH-native connectivity preflight & log summary)
└── docs/                       # Architecture, installation, and benchmark documentation
```

For a deeper walkthrough of the five-layer architecture and request lifecycle, see [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

## Key Architectural Invariants

Smart Flash enforces core structural and billing invariants automatically in `tests/r6/nextgen-lock/`. Any PR that violates these checks will fail Vitest.

### 1. ≤ 600 Lines per Production File
Every production code module (`.ts`, `.tsx`, `.mjs`, excluding `.d.ts` and `.d.mts`) under `src/` and `subscription/` must remain **at or below 600 lines** (`tests/r6/nextgen-lock/inv-12-arch-dag-and-no-hardcode.spec.ts`). When a feature grows a module past this ceiling, split along clear layer boundaries rather than compacting formatting.

### 2. Zero Circular Imports (0-Cycle DAG)
The module dependency graph across `src/` and `subscription/` must be a strict directed acyclic graph with **zero cycles** (Tarjan SCC count = 0) for both:
- the runtime value import graph, and
- the full static module graph (including `import type` and `export type`).

### 3. Declarative Provider Rules & Host Decoupling
- **No scattered vendor hardcoding**: Provider-specific rules, route IDs, custom host matchers, and private headers belong in `subscription/profiles/` and `subscription/quota-adapters/`, not in routing, queueing, transport, or UI modules.
- **Shrink-only host boundaries**: Direct imports of `@deepseek-ai/dsh-*` and `@deepseek-ai/cordis` are restricted to explicit adapter allowlists in `inv-12-arch-dag-and-no-hardcode.spec.ts`. Pure core modules must remain host-independent.

### 4. `Pay Never` for Background, Auxiliary, and T3 Traffic
DeepSeek official balance is **off by default**. Even when a user explicitly enables it for interactive chats, the following traffic classes must **never** route to official balance:
- Smart Flash auxiliary requests (such as titles and compaction routed by the plugin),
- Cache warming requests, and
- T3 / Harness Bridge work sessions and their child tasks (`officialBalanceServesT3: false` in `subscription/bridge-port.ts`, enforced in `subscription/lines.ts` and `subscription/send-gate.ts`).

### 5. Dual-Lock Official Billing
When official balance is enabled, the selected funding source — **signed-in DeepSeek wallet** vs. **DeepSeek API key** — is locked in both directions (`subscription/host-providers.ts`, `subscription/account-line.ts`, `subscription/host-commands.ts`):
- Choosing the signed-in wallet must never silently switch charges to an API key if the user signs out or adds a key.
- Choosing an API key must never silently switch charges to the signed-in wallet if that key is removed or invalid.
- Cold-start initialization must avoid falsely locking a source before host credentials are hydrated.

## Updating Bilingual UI Strings (`EN` / `中文`)

Smart Flash supports live `EN / 中文` switching across the dashboard, quick panel, composer, settings, and developer diagnostics via two files:

1. **`subscription/client-i18n.ts`** — Client locale store and React integration:
   - Call `useLocale()` inside React components so they re-render immediately on language toggle.
   - Use `t(zh, en)` for inline UI labels, headings, descriptions, and button copy:

```tsx
import { t, useLocale } from './client-i18n.ts'

export function ExampleBadge() {
  useLocale()
  return <span>{t('自动选路', 'Auto-route')}</span>
}
```

   - Use `tr(text)` or `trOpt(text)` when rendering dynamic or server-emitted Chinese strings that need translation in English mode.

2. **`subscription/client-i18n-map.ts`** — Pure server-string mapper:
   - Maps server-emitted Chinese status, failure, receipt, and route strings to English via `EXACT` and `translateServerText()`.
   - **Must keep zero internal imports** so it never introduces a cycle in `subscription/`.
   - When adding a new server-emitted Chinese status or label, add its exact English mapping to `EXACT` in `subscription/client-i18n-map.ts` and wrap its UI rendering with `tr()` / `trOpt()`.

### Testing Both Locales
Under Vitest (`VITEST` / `NODE_ENV=test`), `getLocale()` defaults to `'zh'` so existing Chinese assertions remain stable. To test English rendering, call `setLocale('en')` in your test and always clean up with `resetLocaleForTests()` in `afterEach`:

```ts
import { afterEach, expect, it } from 'vitest'
import { resetLocaleForTests, setLocale, t } from '../../subscription/client-i18n.ts'

afterEach(() => {
  resetLocaleForTests()
})

it('renders English copy when locale is en', () => {
  setLocale('en')
  expect(t('官方余额', 'Official Balance')).toBe('Official Balance')
})
```

## Running Typechecks and Tests

Run both TypeScript entry checks and the Vitest suite before opening a pull request:

```bash
# Typecheck server and client live bundles
pnpm run check

# Or run each tsconfig individually
pnpm exec tsc -p tsconfig.live.json
pnpm exec tsc -p tsconfig.live-client.json

# Run the full Vitest suite
pnpm test
```

You can also target specific invariant or feature suites while iterating:

```bash
# Architectural guardrails (0-cycle DAG, <= 600 lines, no vendor hardcoding, host decoupling)
pnpm exec vitest run tests/r6/nextgen-lock/inv-12-arch-dag-and-no-hardcode.spec.ts

# All invariant lock specs
pnpm exec vitest run tests/r6/nextgen-lock/

# Official balance & Pay Never contract tests
pnpm exec vitest run tests/r6/official-balance/
```

## Submitting a Pull Request

1. Keep changes scoped to a single fix or cohesive feature.
2. Add or update Vitest regression tests for behavior changes and bug fixes.
3. Verify `pnpm run check` and `pnpm test` pass without regressions.
4. Confirm both `EN` and `中文` copy are updated for any UI changes.
5. Review your diff for zero secrets, zero credentials, zero private account identifiers, and zero local machine paths.
6. Complete the checklist in the pull request template.
