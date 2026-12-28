# Contributing

**English** · [简体中文](#参与贡献)

Thank you for helping. Bug reports, provider requests, translations and code are all welcome.

## Set up

You need Node.js 24 (from `24.22.3`) and pnpm 11.

```sh
pnpm install --ignore-scripts
node scripts/ci-hygiene.mjs                  # repository rules
node scripts/l1-micro-probes.mjs --repo .    # quick checks, a few seconds
pnpm check                                   # type checks
pnpm test                                    # all tests
```

## House rules

`scripts/ci-hygiene.mjs` checks these on Linux, macOS and Windows:

- Files in `src/` and `subscription/` have at most 500 lines. Split by topic instead of growing one file.
- UTF-8 without a byte order mark, and LF line endings.
- No circular imports, and no `node:` modules in anything that runs in the panel.
- No runtime dependencies.
- No keys, tokens or personal paths, not even in tests.
- `package.json` and `RELEASE.version` have the same version.
- User-visible changes go into [CHANGELOG.md](./CHANGELOG.md) under `[Unreleased]`, in Chinese and English. Keep the format described at the top of the file, because release notes are generated from it.

Text in the interface needs both Chinese and English. Fix a bug by first adding a test that fails.

Storage must survive going back to an older version. Do not add fields to the SQLite table `endpoint_config_v2`. Put new data in its own versioned file, as described in [JSON and storage formats](./docs/SCHEMA-CONTRACTS-V1.md).

## New DSH versions

DSH publishes to npm every day or two. [`dsh-canary.yml`](./.github/workflows/dsh-canary.yml) looks once a day, runs all tests on a version it has not seen, and opens an issue if something broke. The issue names the tests, the DSH interface behind them and where we use it. To try a version by hand, in a copy of the repository because `pin` rewrites `package.json` and `pnpm-workspace.yaml`:

```sh
node scripts/dsh-canary/cli.mjs pin 0.4.0-rc.1 && npx --yes pnpm@11.21.0 install --ignore-scripts --no-frozen-lockfile
node scripts/dsh-canary/cli.mjs run 0.4.0-rc.1 --out canary/0.4.0-rc.1
```

`scripts/dsh-canary/base.json` holds the version everything is compared with. Change it when we move to a newer DSH.

## Adding a subscription provider

Please bring:

1. Links to the official plan page, terms of service and API reference.
2. The exact address, key format, region and model names.
3. Proof of what happens when quota runs out. If the API cannot show that extra charges are off, the plan can only be added as quota-only.
4. Tests with made-up replies: a valid one, broken ones, a wrong region and a wrong key prefix.

## Adding a coding tool

Automatic setup needs all of these:

1. The tool can read its key from an environment variable and does not write it to disk. Show where in its code or documentation.
2. Writing twice gives the same result, and the user's own settings and MCP servers stay untouched.
3. `remove` takes out only what was added.
4. You say clearly what you really ran and what you only simulated.

## Before you open a pull request

Run the commands above. If you changed packaging, also run:

```sh
npm pack
node scripts/verify-release-tgz.mjs --fix-0755 <package>.tgz --json
node scripts/verify-release-tgz.mjs --verify <package>.tgz --json
```

---

## 参与贡献

报告问题、想要新的服务商、改翻译、写代码，都欢迎。

- **准备环境**：Node.js 24 和 pnpm 11，命令见上面。
- **代码**：`src/` 和 `subscription/` 里每个文件最多 500 行，UTF-8、LF，不加运行依赖，不循环引用。修 bug 先加一条会失败的测试。界面文字中英文都要有。
- **更新日志**：用户能感觉到的变化，写进 `CHANGELOG.md` 的 `[Unreleased]` 一节，中文英文都写。格式照文件开头那行说明，发版正文是从这里自动生成的。
- **DSH 新版**：[`dsh-canary.yml`](./.github/workflows/dsh-canary.yml) 每天查一次 npm，有没测过的 DSH 就跑全部测试，坏了会开一个 issue，写明坏了哪些测试、是哪个 DSH 接口、我们在哪里用到。手动试的命令见上面。`scripts/dsh-canary/base.json` 里是拿来对比的版本，换主测版时改它。
- **存储**：要能退回旧版本，新数据放进单独的、带版本号的文件。
- **加服务商**：带上官方的套餐页、条款和接口文档。最重要的是说清楚额度用完以后会不会另外扣费，查不清的只能看余量。
- **加编程工具**：它要能从环境变量读密钥，不把密钥写进文件。请写清楚哪些是真跑过的，哪些是模拟的。
