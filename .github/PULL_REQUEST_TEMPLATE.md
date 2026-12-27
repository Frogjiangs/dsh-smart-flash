## Summary

<!-- Describe what this PR changes and why. Link related issues below. -->

Closes #

## Scope & Impact

- **Area**: <!-- routing / billing safety / provider profiles / UI / tests / docs -->
- **DSH compatibility**: <!-- 0.3.x / 0.4.x / both -->
- **Billing-safety impact**: <!-- None, or explain how official-balance and Pay Never guarantees are preserved -->

## Verification

<!-- List the exact commands executed and observed outcomes. -->

- [ ] `pnpm exec tsc -p tsconfig.live.json`
- [ ] `pnpm exec tsc -p tsconfig.live-client.json`
- [ ] `pnpm test`

## Checklist

- [ ] **Typecheck passes**: Both `tsconfig.live.json` and `tsconfig.live-client.json` (`pnpm run check`) pass cleanly.
- [ ] **Vitest tests pass**: Full `vitest run` suite passes, including new or updated regression tests covering this change.
- [ ] **≤ 600-line limit & 0-cycle DAG**: Every production file in `src/` and `subscription/` stays ≤ 600 lines and preserves the 0-cycle DAG, declarative provider boundaries, and host-decoupling invariants (`tests/r6/nextgen-lock/inv-12-arch-dag-and-no-hardcode.spec.ts`).
- [ ] **Billing safety intact** *(if applicable)*: `Pay Never` holds for background/auxiliary requests, cache warming, and T3/bridge sessions (`officialBalanceServesT3: false`); dual-lock official billing source behavior is preserved.
- [ ] **Bilingual UI coverage** *(if changing UI text)*: All user-facing strings support `EN` and `中文` via `subscription/client-i18n.ts` (`t()` / `useLocale()`), and any new server-emitted Chinese labels are mapped in `subscription/client-i18n-map.ts` (keeping zero internal imports in `client-i18n-map.ts`).
- [ ] **Zero secrets or PII**: Diff checked to ensure no API keys, tokens, credentials, private account IDs, raw conversation logs, or local machine paths are committed.
