# Security and billing safety

This policy covers Smart Flash v0.6.13 on DeepSeek Harness (DSH) Desktop 0.3 and 0.4. See the [installation guide](./docs/INSTALL.md) for setup and removal.

## Keep DeepSeek metered billing off

**Official balance (官方余额) is off by default.** With it off, Smart Flash excludes the official balance from routing, even when every subscription is exhausted. Check the switch after an upgrade because saved preferences can survive reinstallation.

To stay within your subscription, also disable overage billing and automatic top-ups at each provider. A subscription request can still consume quota. DSH models selected outside Smart Flash follow their own billing settings.

| Request | Can Smart Flash use official balance? |
| --- | --- |
| Flash 1214 in an ordinary DSH conversation | Only when explicitly enabled. Auto mode prefers available subscriptions. Selecting the official route directly can incur charges immediately. |
| Ordinary DSH child tasks | They can inherit a paid route or use paid fallback when enabled. Leave the switch off to prevent this. |
| T3 work sessions, bridge-marked requests and their child tasks | Never. These requests stay on subscriptions even when official balance is enabled. |
| Smart Flash auxiliary requests, including titles and compaction | Never. Auxiliary requests are restricted to subscriptions. |
| Cache warming or other models exposed by Smart Flash | Never. Warming resends context to a subscription provider and uses quota. |
| Unrecognized custom providers | Classified as metered and isolated. Existing unsupported bindings stay disabled, including for fallback and warming. |

### What happens when billing is enabled

- **The billing source is locked in both directions.** If you choose the signed-in wallet, adding an API key or signing out cannot redirect charges to that key. If you choose an API key, removing it cannot redirect charges to the wallet. Restore the chosen source or explicitly select another one.
- **The composer shows 官方** when a paid request is next. Check the yellow **官方余额** label under **本会话** for the route actually used. Turning the switch off cannot reverse a request already sent.
- **Only subscriptions count toward T3 capacity.** The Smart Flash integration reports `officialBalanceServesT3: false` independently of the user's official-balance switch.

**DSH 0.4 users** should check **Settings → Models → Auxiliary model** after disabling or removing Smart Flash. DSH defaults may resume using the signed-in DeepSeek balance for titles, timelines or translations. A separately selected auxiliary model follows its own settings.

## Data flow and retention

**Smart Flash sends no analytics or usage telemetry to the project.** DSH sends model requests and their context to the chosen provider. Key validation and quota refreshes also contact providers. Automatic routing can change which provider receives the context. Enable only providers you trust with the conversation.

| Data | Storage and controls |
| --- | --- |
| API keys | Managed by DSH under **Settings → Models**. Removing a route or uninstalling Smart Flash leaves DSH credentials in place. Revoke compromised keys with the provider. |
| Provider errors and diagnostics | Smart Flash masks known credentials and recognizable key patterns, including authorization headers and keys in URLs. The run log limits fields and filters secrets, addresses and local paths. |
| Local run log | Records time, purpose, account labels, route, status codes, token counts and a hashed session identifier. It excludes prompts, answers, tool arguments and API keys. Logs rotate at **14 days or 64 MiB total**, whichever limit is reached first. |
| Local settings | Stored under `state/smart-flash-subscriptions/` in the DSH data directory. Cache-warming settings may also use `state/smart-flash-v2/`. These directories can survive removal. |

The panel's recent requests clear on restart. The retention limits above apply to Smart Flash run logs. DSH chat history and provider-side records have separate retention policies. To erase plugin state, quit DSH completely and remove only the two plugin directories listed above. This resets routing preferences.

## Report a vulnerability or unexpected charge

1. **Contain the issue.** Stop pending work, turn off official balance and check provider usage. Revoke any exposed credential. If needed, switch affected conversations to another model and disable the plugin.
2. **Report privately.** In this repository, open **Security → Advisories → Report a vulnerability** if available. If private reporting is unavailable, open a public issue requesting a private channel and omit sensitive details.
3. **Include a minimal example.** Give the plugin and DSH versions, operating system, request type, switch state, expected route and observed result. Use invented account labels. For a billing issue, include the approximate time and time zone. Avoid repeating a charge to reproduce it.

Never post credentials, raw logs, conversation text, local paths, billing identifiers or unredacted screenshots. Review diagnostic text before sharing it, especially account labels and custom provider errors.
