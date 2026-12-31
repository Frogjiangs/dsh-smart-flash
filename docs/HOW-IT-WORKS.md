# How it works

**English** · [简体中文](./HOW-IT-WORKS.zh-CN.md) · [Back to the home page](../README.md)

When you send a message in DSH, Smart Flash answers four questions: which account gets it, can it go now, what happens if it fails, and will it cost money. This page takes them in order.

```mermaid
flowchart LR
    A["Your chat"] --> Q["Queue<br/>four levels"]
    B["Background tasks"] --> Q
    Q --> R["Pick an account<br/>cache · quota · speed"]
    R --> S["Subscription account"]
    S -->|"answer starts"| D["DSH"]
    S -.->|"fails before that"| R
    R -->|"enabled, no subscription can answer and billing checks pass"| P["DeepSeek balance<br/>recorded before sending"]
    P --> D
```

## Which account gets it

### Existing chats: cache first

Providers keep recently read context for a while, and reading it from that cache costs 1/50 of reading it again. So an existing chat first looks for the account that answered last and stays there if possible.

What happens when that account is full depends on how the provider stores its cache:

| Provider | Between accounts | When the account is full |
| --- | --- | --- |
| OpenCode Go | One shared cache | Moves to a free account of the same provider at once |
| All others | Separate caches | Waits up to 15 seconds for the original, then moves |

Caches are never shared between providers, so moving to another provider is the last choice.

### When it moves on purpose

- **The route is too slow.** It takes more than 1.5 times as long as the fastest one, and the fastest one has measured results, a free seat and quota left.
- **Usage counts double right now.** If the context is 150,000 tokens or less, the chat can move from a subscription in peak hours to one at the normal rate.
- **Little room for an answer.** Auto estimates how much space the history, images and new message need. If the current subscription has too little room for a reply, Auto favors an available subscription with a larger window.

These changes apply when you send a new message. If the provider rejects a request because the context is too long, Smart Flash does not immediately resend it. For your next long message in the same chat with the same model, Auto checks for a larger window again. A manual choice stays in effect.

### New chats: quota and speed

By default, work is balanced by monthly quota. The share that is left is divided by the days until reset, and the highest result goes first. The 5-hour and weekly limits count too. Between similar accounts, the faster one is chosen. You can also set your own ratio or a fixed order.

Speed comes from recent real requests: time to the first token and tokens per second. Older results count for 70% and the newest for 30%.

## Cache warming

When a long chat (4,000 tokens of context or more) goes idle, its context is sent again from time to time (every 30 minutes for OpenCode Go, every 4 for other providers) with a request for a single token. The provider sees the context being read and keeps it in cache.

- Up to 3 hours for foreground chats, 15 minutes for background tasks and subtasks, and 64 chats at a time. Background tasks on Go need no refresh, since the cache outlives those 15 minutes anyway.
- Long interactive chats in connected Claude Code and Codex sessions are refreshed too, after 30, 60 and 90 minutes. This needs an OpenCode Go account, 16,000 tokens of context, and somebody who has already come back to the chat once. One-shot runs (`claude -p`, `codex exec`), SDK/script runs, subagents, and tools whose batch mode cannot be told apart from full screen (such as OpenCode) are left out.
- A refresh that finds no free seat is tried again 4 minutes later. An archived chat is no longer refreshed.
- It stops at once when the chat has a real request, and gives up its seat when another request needs it.
- It uses subscription quota only and skips accounts that are used up or below 5%.
- It writes nothing into the chat and does not appear under **This chat**.

**Is it worth it?** At DeepSeek list prices, one refresh costs about 1/50 of a full reread. After about 49 refreshes you break even with a single reread. That is why it has a time limit. A full 3 hours takes 44 refreshes at one every 4 minutes, but only 5 at one every 30 minutes.

**How long does a cache last?** On December 28, 2026 we measured it on a real OpenCode Go account. Each context was written (or refreshed once), left alone, and read again after a set time.

| Left alone for | Caches lost |
| --- | --- |
| Up to 20 minutes | 0 of 217 |
| 30 minutes | 1 of 110 |
| 45 minutes | 2 of 42 |
| 60 minutes | 6 of 52 |
| 75 minutes | 2 of 9 |
| 90 minutes | 2 of 18 |
| 2 hours | 7 of 8 |
| 3 hours or more | 37 of 37 |

- Contexts were about 8,000, 30,000 and 100,000 tokens long. A cache was either all there or all gone.
- These are the full day's counts, and one context can be counted several times. The chart in the repository README is an earlier snapshot of the same test.
- A refresh restarts the clock, even when it asks for a single token.
- Go accounts share one cache: what one account wrote, another could read right away and 10 minutes later.
- This covers off-peak hours, OpenCode Go and the Flash model only. Other providers have not been measured this way. These are observations, not promises by the provider, and they can change at any time.

## Queue and concurrency

| Level | Requests | How they wait |
| --- | --- | --- |
| 1 | The chat you are in, and any compaction it is waiting for | First, and may use the reserved seat |
| 2 | Automatic follow-ups with nobody watching | Next |
| 3 | Background subtasks and tasks sent in by other apps, such as T3 Code | Leave any reserved seat for chats |
| 4 | Small jobs such as titles and timelines | Use unreserved seats only, without waiting |

Within a level, first come, first served. A request that waits for one account does not block work on another.

**Why did the chat get a reply but no title?** When your available subscriptions can handle two or more requests at once, Smart Flash reserves the last slot for foreground chats. Suppose your only subscription is a Go account with a limit of two. While one slot is producing the reply, Smart Flash keeps the other free for you and skips the title. It won't queue the title or charge your official balance for it. When you send a new message in Auto, Smart Flash can stop a title in progress if that frees a subscription slot and avoids a charge. Tool continuations, automatic resumes and retries keep their usual routing. They leave titles running.

Two entries configured with the same API key share one concurrency and rate-limit pool instead of doubling capacity.

**How many run at once** is learned from real requests. No extra ones are sent to test it:

- One fewer after a rate limit or three clear slowdowns in a row. Reductions are at least 2 minutes apart, and at least 1 always stays.
- One more after 5 minutes, if the limit was reached in that time and enough requests finished well. Repeated rate limits double the wait, up to 60 minutes.

A limit you set by hand in the panel always wins.

## When something fails

It comes down to one question: has the answer started?

**Not yet.** The cause decides what happens, and another subscription is tried when possible.

| Cause | What happens |
| --- | --- |
| Too many requests | Waits as long as the provider says, or uses another account first |
| Quota used up | Remembers the reset time and leaves the account alone until then, even after a restart |
| Provider outage | Uses another route and checks back later |
| This message was refused | Counts for this message only. The account is not paused |
| Key, permission or region problem | Pauses the account and shows where to fix it |

If Auto is about to use an enabled Official Balance, a foreground chat may wait once. This applies when only one subscription is rate-limited, its first explicit retry time is within a second, and a seat and enough time remain. Auto checks again when the wait ends. Another rate limit may still lead to a charge. To prevent charges, turn off Official Balance before sending.

It waits about 45 seconds for the first token, longer when the context is very long.

**Already started.** It does not switch, so two accounts are never mixed in one reply and tools are not run twice. If nothing new arrives for 90 seconds, the attempt ends and DSH decides whether to redo it, at most twice.

## Will it cost money

DeepSeek Official Balance is a separate path. All of these must be true:

1. You turned on Official Balance and chose whether the login wallet or an API key pays.
2. It is a normal DSH chat or one of its subtasks. Warming, titles, tasks sent in by other apps and external tools are excluded.
3. With **Auto**, no subscription can answer and no upgrade issue blocks payment. If an enabled Go or Ollama Cloud account has extra trailing slashes or a conflicting model URL, Auto can still use other subscriptions. It cannot charge Official Balance until you fix or disable the affected accounts. Choosing Official Balance manually may still incur charges.

Before sending, the step is recorded in `paid-steps.jsonl` on your computer and flushed to disk. If that fails, nothing is sent. After a crash or power cut, the record stops the same step from being paid for again. This may block one retry too many, but it will not pay twice.

## Compaction

DSH summarises the context when it gets too long. Smart Flash lets you choose when:

| Level | DSH 0.4 | DSH 0.3 |
| --- | ---: | ---: |
| Balanced `512k` (recommended) | about 461,000 tokens | about 381,000 tokens |

`256k` compacts earlier and suits tight quota or frequent moves. The default, **Long**, follows the smallest window among your enabled routes, including Official Balance while it is on: it suits reading many files when only large-window accounts (such as 1M) are enabled, but enabling a smaller account (such as 128k) makes DSH compact earlier. Accounts with a context window below 128,000 tokens are kept out of DSH Smart Subscription (external tools still follow their own model limits).

On DSH 0.4, when a chat no longer fits in the summary request, compaction drops the oldest messages whole, including short ones. They remain in the local session log. Smart Flash warns above the composer before and after compaction.

To keep more of the history, turn off Official Balance first, then temporarily disable all the smaller accounts listed in the warning. Switch from `256k` to **Long** if needed. Picking a large account by hand leaves the compaction window unchanged. Supply any material that was already omitted again.

## The local gateway

Other coding tools talk to an endpoint on `127.0.0.1` that only this computer can reach. It translates four common APIs into what the providers expect. Requests then join the same queue as DSH and use the same accounts.

- Subscriptions only. It can never reach Official Balance.
- Free seats are shared like this. DSH chats go first. When there is no free seat, external tools give up one request. While DSH is using a seat, the other free seats go to external tools. After 5 minutes without activity in DSH, external tools can use every seat.
- A conversation from an external tool stays on one account until that account is full, so its cache is kept.
- If it was on when you closed DSH, it comes back by itself. If you turned it off by hand, it stays off.
- OpenCode Go and Ollama Cloud need your permission, recorded per account. External tools never touch an account you have not confirmed. For MiniMax, Tencent Cloud, Bailian, Qianfan, ZenMux and StepFun Global, confirmation on the account card covers both DSH and the gateway. StepFun Global also needs a recent prepaid account check.
- Each tool has its own token. The gateway keeps only a fingerprint to check it against, not the token itself.

To connect a tool, see [Connecting other coding tools](./CLIENTS.md).

## Where to look in the code

| To learn about | File |
| --- | --- |
| Picking an account | [choose.ts](../subscription/choose.ts) |
| The queue and seats | [lines.ts](../subscription/lines.ts), [lines-queue.ts](../subscription/lines-queue.ts) |
| Learning concurrency and speed from real requests | [line-health.ts](../subscription/line-health.ts) |
| Cache warming | [session-warmer.ts](../subscription/session-warmer.ts), [gateway-warmer.ts](../subscription/gateway-warmer.ts) for connected tools |
| Telling errors apart | [failures.ts](../subscription/failures.ts) |
| Recording paid steps | [paid-steps.ts](../subscription/paid-steps.ts) |
| The last check before sending | [send-gate.ts](../subscription/send-gate.ts) |
| The gateway | [gateway-engine.ts](../subscription/gateway-engine.ts) |
