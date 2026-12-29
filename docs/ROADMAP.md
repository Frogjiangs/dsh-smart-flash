# What comes next

**English** · [简体中文](./ROADMAP.zh-CN.md) · [Back to the home page](../README.md)

If there is no date, it is not decided yet. If you need something, or something gets in your way, [tell us](https://github.com/Frogjiangs/dsh-smart-flash/issues).

## Priorities for 0.9.x

These are our plans, in priority order. See the [changelog](../CHANGELOG.md) for what has shipped.

1. **Simplify setup.** Reuse a DSH account or choose a supported plan and enter one API key for chat. Smart Flash will fill in the endpoint, protocol and recommended model. You can also enter a custom endpoint from the start. We’ll ask for clarification when a choice could change the region, permissions or billing.
2. **See whose quota you used.** Separate the status of saved settings, account permissions, quota checks and chat replies. After the first request or a switch, see the account and model Smart Flash could observe and the reason for switching. Releases will include key and usage links, terms, price references and verification dates. If a price is missing, we’ll label the cost as unknown. The plan’s time zone determines peak hours. You’ll see the next change in local time. Active chats won’t be forced to switch accounts when a peak period starts.
3. **Undo changes.** Preview what an update would change. Keep custom endpoints, the connection IDs used by older chats, disabled accounts and payment choices intact. After disconnecting, you should still be able to use your original tools.

## 1.0: the stable release

We’ll define the stable support list once common setups work reliably on more people’s computers. For each supported setup, you should be able to connect on your own, identify the payment source and recover from a failed update. We’ll distinguish live account tests, simulated replies and preview support.

We’ll keep the [CLI `--json` and local storage formats](./SCHEMA-CONTRACTS-V1.md) compatible across 1.x upgrades and rollbacks. If a version cannot read newer data, it should preserve the original and explain how to recover.

## After 1.0

- **More subscriptions.** Once an API can show whether a plan may charge extra, plans that are quota-only or unused today can join.
- **More systems.** Apple Silicon macOS (DSH 0.4) has passed an end-to-end check with simulated replies; Intel Macs and real-account testing are next.
- **More editor tests.** Exercise Zed tool calls and run chats with a live provider account.
- **Cheaper warming.** Adjust how often and how long it runs to how long each provider really keeps a cache.

## Not planned

- Switching to pay-as-you-go automatically when quota runs out.
- Opening the local gateway to your network or the internet.
- Writing plain-text keys into a tool's config just to support one more tool.
