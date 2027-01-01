# JSON and storage formats, v1

[Back to the home page](../README.md) · [Command-line reference](./CLI-REFERENCE.md)

This page is for people who write scripts against `smart-flash --json` or work on the code. The formats below are fixed for v1. New fields may be added and are always optional. Removing or changing a field needs a new version of the format.

## What every `--json` reply has in common

- One JSON object on standard output: `{ command, lang, ...result }`. The exit code is `0` when `ok` is `true` and `1` otherwise.
- Argument errors report the recognized command name even when options precede it. If no command is recognized, `command` is `"help"`.
- `diag --json` is the exception. It writes its report directly, without `command`.
- Normal `status`, `scan` and `caps` reports omit `text`. Help replies include it.
- Replies omit tokens, provider keys, authorization headers, email addresses and prompts.
- Two commands show full paths to help you locate files on this machine. `paths` lists local directories in its fields and in `text`. `serve --pool-db` echoes the supplied path in `poolDb` and in the dry-run text. Shared diagnostics, including `diag`, must never include these paths.

In the tables below, HTTP wire names are `chat`, `responses`, `messages` and `gemini`.

## help, paths, serve and probe

These commands return `command`, `lang` (`en` or `zh`), `ok` and `text`. Invalid arguments return `error: "args"` and exit 1.

| Command | Additional fields and behavior |
| --- | --- |
| `help` | No command means `help`. Both `help status` and `status --help` report `command: "status"` without querying the gateway. |
| `paths` | `configDir`, `dshHome`, `stateDir` and `logsDir` are strings. `DSH_HOME` changes the host, state and log paths independently of `configDir`. |
| `serve` | `host` is `127.0.0.1`. `port` is an integer from 1 to 65535, default 18432. `tokenEnvVar` defaults to `SMART_FLASH_TOKEN`. `poolDb` appears only when supplied. `dryRun` and `running` are booleans. Only a successful start with a gateway owner sets `running` to true. |
| `probe` | The bare command prints usage. `--format-sample` adds `sample: true` to an offline result. Formatted results include `title`, `readOnlyNote`, `statusLabel`, `billingGuard` (`subscription-only` or `warn-hybrid`), `billingGuardLabel`, `summaryLine`, `diagnosticLine`, `lines` and `windows`, plus optional `endpoint` (redacted origin and path), `model`, `money`, `warning`, `reasonCode`, `reasonLabel`, `detailReason` and `retryAfterMs`. Missing credentials return `error: "key"`. A failed reading can return `ok: false` with a `reasonCode` and no `error`. |

## status

| Field | Type |
| --- | --- |
| `ok` | boolean |
| `error` | string, the code of the first failed check, optional |
| `baseUrl` | `http://127.0.0.1:<port>` |
| `models[]` | `{ id, wires?, contextWindow?, maxOutputTokens? }` |
| `checks[]` | `{ id, state, code, action?, command? }` |

`id` is `listener`, `auth`, `models`, `count-tokens`, `x-api-key` or `wrong-token`. `state` is `pass`, `fail` or `skip`.

The command connects straight to `127.0.0.1` and ignores proxy settings. It asks without the token first and sends the token only after the gateway has answered `401`. It never calls a model.

## scan

| Field | Type |
| --- | --- |
| `ok`, `readOnly` | `true` |
| `platform` | string |
| `all` | boolean |
| `summary` | `{ total, detected, configured, unconfigured, unsafeLinks, eol, bridgeCoexistence, unreadable?, incomplete?, outsideHome? }`, all integers |
| `harnesses[]` | `{ id, label, category, mode, status, detected, detectedBy, bridgeDetected, eol, configDisplay?, truncated?, nextCommand }` |

- `mode`: `write-25`, `env-launcher`, `bridge-mcp`, `acp` or `eol-legacy`. In `write-25`, the number is part of the name, not a count.
- `status`: `configured`, `detected-unconfigured`, `unsafe-link`, `unreadable`, `incomplete`, `outside-home`, `eol` or `not-detected`.
- `detectedBy`: any of `path`, `config`, `dir`, `link` and `unreadable`.
- `nextCommand`: string or `null`.

Files are read without following links, only inside the home folder (paths redirected outside `$HOME` are marked `outside-home` and not checked). Text markers are scanned in 64 KiB chunks up to 4 MiB per file (1 MiB for structured YAML/JSON configs); files exceeding the cap without matching markers are marked `incomplete` with `truncated: true`.

## init

| Call | Reply |
| --- | --- |
| `init --list` | `{ ok, harnesses[], text }`, each with `id`, `label`, `category`, `transport`, `wires`, `defaultWire`, `writeFormats` and `status` |
| `init <tool>` | `{ ok, clientId, wire, transport, mode?, snippet, launch?, steps[], text }` |
| `init <tool> --write` | `{ ok, error?, clientId, wire, transport, write, launch?, text }` |

`transport` is `http`, `acp` or `bridge-mcp`. HTTP guides return a protocol name in `wire`, and their list entries return one in `defaultWire`. ACP and Bridge MCP guides return `wire: null`. Their list entries return `wires: []` and `defaultWire: null`.

`write` is `{ status, action?, target, paths[], published?, backup? }`, where `status` is `created`, `updated`, `unchanged`, `dry-run` or `failed`.

## remove

`{ ok, error?, clientId, write?, text }`. `write` has the same shape as above, with `status` being `removed`, `deleted`, `absent`, `dry-run` or `failed`. The previous file is saved as `<file>.remove.bak`. A dry run writes nothing.

## doctor

`{ ok, error?, checks[], text }`. Each check is `{ id, state, code, action?, command?, … }`, with `state` being `pass`, `fail` or `skip`. If a model does not say which APIs support tools, there is a single `{ id: "tools", state: "skip", code: "CAPABILITY_UNKNOWN" }` entry.

## caps

| Call | Reply |
| --- | --- |
| `caps list` | `{ ok, action, lang, readOnly, defaultPolicy, unreadable, caps[] }`, each cap `{ client, maxConcurrent, maxPerWindow }` |
| `caps set` | `{ ok, action, lang, client, aliasNormalized?, normalizedFrom?, cap }` |
| `caps clear` | `{ ok, action, lang, all, client?, aliasNormalized?, normalizedFrom?, cleared[], changed, recovered? }` |

`maxConcurrent` is 1 to 32, `maxPerWindow` is 1 to 600, and either can be `null`. `defaultPolicy` is `uncapped`.

Errors: `INVALID_ACTION`, `INVALID_CLIENT`, `INVALID_BOUNDS`, `INVALID_ARGS`, `CONFIG_UNSAFE`, `STORE_CORRUPT`, `STORE_UNSUPPORTED`, `STORE_FULL`, `STORE_BUSY` and `WRITE_FAILED`.

When a newer schema has a compatible `clients` table, changes to known limits preserve unknown fields, including large numeric IDs and precise decimals. An older writer must reread the file if its bytes changed, or if someone created or removed it.

An unsupported document or a table with more than 64 clients returns `STORE_UNSUPPORTED` and exit code 1 for every `caps` command. The file remains unchanged. For a damaged file, `caps list` sets `unreadable` to true. Only an explicit `caps clear --all` can reset it, after saving a byte-for-byte copy as `client-caps.v1.json.<id>.bak` in the same directory.

## completion

`{ ok, text }`, or `{ ok: false, error: "UNKNOWN_SHELL", text }`. The script is plain ASCII and the same in both languages.

## diag

At most 8 KiB.

| Field | Type |
| --- | --- |
| `version`, `lang`, `platform`, `arch`, `nodeVersion` | string |
| `scan` | `{ summary, harnesses[], omitted }` or `null`, at most 20 tools |
| `status` | `{ ok, error, modelCount, wires[], checks[] }` or `null` |
| `telemetry` | `{ totalActive, clientCount, okCount, errCount, wires[], recentErrors[] }` or `null` |

Only known public words are printed, and unknown tools appear as `other`. If anything private is still found, the command stops with `DIAG_REDACTION_FAILED` and prints nothing.

## Files on disk

Going back to an older version must never lose settings. That is why new data goes into its own versioned file instead of an existing one.

| What | Where | Rule |
| --- | --- | --- |
| Limits per tool | `gateway/client-caps.v1.json` in the state folder | `{ "schemaVersion": 1, "clients": { "<id>": { "maxConcurrent"?, "maxPerWindow"? } } }`, at most 64 tools. Unknown keys are kept. An unsupported file is never overwritten. See the [caps recovery rules](#caps) for damaged files |
| Access for tools | `gateway/clients.json` in the state folder | Fingerprints and short prefixes only, never whole tokens |
| Cache totals | `savings.v1.json` in the state folder | Daily totals per provider. No chats, models or account names |
| Cache writer coordination | `savings.v1.json.lock` beside the totals | Empty SQLite lock file shared by windows. Never contains totals or account details |
| First unsaved totals | Empty `savings-pending-<start>-<pid>-<suffix>` directory beside the totals | The name carries a start timestamp, process ID and six random characters. A live writer can bound the first history import in another window. The writer removes its own empty marker on save or close |
| Accounts and routing | SQLite table `endpoint_config_v2` | Never gets new fields. Older versions reject a row with fields they do not know |

JSON settings are private to your user account and are replaced in one step. The paid-step journal uses a separate append protocol.

The panel keeps `tokenLimit` (`output` or `context`) in memory for the current request history. It does not change the usage ledger, the Bridge receipt or CLI output.

The file `paid-steps.jsonl` records a session, a step identifier, an operation (add or delete), and a timestamp in milliseconds. An add is flushed before an official request is sent. A confirmed rejection can cancel it. The reader accepts earlier records without timestamps and the older del spelling. Unrecognized complete records block further paid attempts.

In 0.9.15, the existing SQLite lock file `paid-steps.jsonl.lock` also holds a single `paid_checkpoint` row. It records the operation count, active mark count and a digest of their identifiers. It stores no session or step names. The JSONL format stays unchanged. The current writer takes an exclusive SQLite lock, flushes its mark and commits the checkpoint before sending. An inherited writer must also show a new mark that no other window has already claimed. A confirmed cancellation is committed before optional compaction.

If the journal no longer accounts for those marks, Smart Flash pauses Official Balance. Keep both files together when moving or restoring state. A new installation with no history is still allowed to make its first approved request. The checkpoint cannot detect the loss of both files across a restart. Quit all instances of DSH after upgrading so that all writers use these checks.

After an interrupted transaction, SQLite may need to roll back before it can read the checkpoint. Preserve the database and any rollback journal. On a read-only rollback error, Smart Flash checks the existing file and journal and lets SQLite reopen the database for recovery without creating a missing file. Recovery never grants permission to repeat a recorded step.

The local files `subscription-bindings.json` and `official-locks.json` record approved custom subscription addresses and Official Balance payment sources. A backup can show that a binding existed. It cannot grant permission to reuse a previous address or payment source. When opening a valid file from an earlier build, Smart Flash creates an empty backup marker if necessary. It leaves the primary and existing backups untouched. If access fails, restore permissions and restart DSH before removing any links. If both copies were already missing before the upgrade, Smart Flash cannot distinguish that state from a first installation.
