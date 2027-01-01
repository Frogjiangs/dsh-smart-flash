# 更新日志 · Changelog

<!-- 格式固定，GitHub Release 正文和文档站时间线从这里自动生成：新版在上；每版「## [版本] - 日期」，下面先「### 中文」后「### English」；各以一行加粗的一句话开头，再列条目，先写用户最能感到的。
     Fixed format, used to generate GitHub Releases and the site timeline: newest first; "## [version] - date", then "### 中文" and "### English"; each starts with one bold line, then items, most noticeable first. -->

0.6.13 是第一个公开版本。0.6.14 到 0.8.0、0.9.6、0.9.8、0.9.10 到 0.9.14、0.9.16、0.9.17 仅供开发，改动随下一次公开发行交付。

0.6.13 was the first public release. Changes from internal builds 0.6.14 through 0.8.0, 0.9.6, 0.9.8, 0.9.10 through 0.9.14, 0.9.16 and 0.9.17 ship in the public release that follows each.

## [0.9.18] - 2027-01-01

### 中文

**多窗口手选线路不再互相覆盖，官方余额记录更稳更快，窄窗、缩放、时区与命令行排查更清晰。**

- 多个 DSH 窗口各自为不同会话手选订阅线路时，改用持锁按会话合并写入，切回「自动」也会记录撤销时间，避免重启后旧手选丢失或被救活；手选上限扩至 2,000 个会话，超限时优先淘汰已确认删除的会话而非正在使用的会话，同时兼容旧版回退；账号库读取纳入单一只读事务快照，且读不全时不再清除自定义订阅手选。
- 付款账本改为内存增量索引与同文件尾追加同步，万级历史记录下无需反复全量重读，且文件格式与检查点保持逐字节向后兼容；启动时安全清理崩溃残留的孤立临时文件，写入临时名带随机后缀与冲突重试。
- 官方余额收到明确拒绝（如 429 限流等确认未扣费状态）后若撤销标记遇锁忙，会在本机内存中短暂重试并校验本次写入令牌，超窗按「付款记录正忙」保守结束，重做前先补撤且绝不误删其他窗口的新付款；无明确 HTTP 状态码的断连或传输错误仍保守保留标记，防止重复扣费。
- 百炼个人版遇到每分钟字数或频次限流（`429 insufficient_quota`）时改走短冷却自动重试，不再误按当天额度用完休息；真实欠费停用或持续额度用尽仍会停用休息，绝不启用按量扣费。地址不符或提供商已移除的旧团队版和不支持套餐，尝试重新打开时会直接说明该套餐暂不支持接入，同时保留关闭和移除能力。
- 套餐说明按模型区分是否已核实高峰扣额（保留 NanoGPT 六种 `v4-flash-latest` 全天 ×1 核实）；区分小米 MiMo 新加坡（`token-plan-sgp`）与阿姆斯特丹（`token-plan-ams`）外层提示，英文界面为仅中文文档链接标明语言；拦截 `aliyun.com`、`baidu.com`、`tencent.com`、`volcengine.com`、`mi.com` 根域名被误存为对话接口，并支持「阶跃stepplan」连写搜索。
- 电脑休眠唤醒且未触发窗口焦点时，超过 2 分钟的新对话旧线路预告会立即撤下并显示更新中，不增加本机轮询或上游查询；最近 30 条回执窗口里同毫秒记录被挤出时，保留记录已展开的估算明细不再收起或错位；6 天及以上或跨日同星期的恢复时刻改显月日，24 小时内跨夏令时偏移的恢复、重置、排队倒计时与网关拒绝语附带紧凑 `UTC±H` 偏移，跨年手选记录显示完整年份。
- 面板窄窗（280 px）故障状态行改为故障词优先、长名称截断悬停显全文；300%–400% 缩放或极矮视口下底栏随主体滚动腾出阅读区，且底栏焦点恢复后同步滚入可视区不裁边；交互按钮与折叠摘要点击高度统一达到至少 24 px，并为重名摘要与链接补齐区分路线/账号/时刻的读屏标签；`Shift+Tab` 顺序经过面板链接；DSH 0.4 原生设置跳转全入口确认目标页已打开，菜单兜底仅限设置弹窗内按钮，不会误点聊天正文同名链接。
- 本机网关收到携带大请求体（3–10 MB）的失效令牌请求时，会在上限内收完请求体再返回 401；`GET /v1/models` 支持只读 `limit`、`after_id` 与 `beta=true` 过滤，并为 `ORIGIN_DENIED`、`PROXY_DENIED`、`NOT_FOUND`、`INVALID_TARGET`、`INVALID_REQUEST` 提供精确双语脱敏提示。
- `smart-flash scan` 与 `diag` 隔离单个不可读目录、区分主目录外路径与真实 `unsafe-link`、分块扫描超 256 KiB 配置并统一支持 UTF-16 LE/BE BOM；`status` 放行合法混写多段长模型名、路径模型名与含 `-hf-`/`-ak-` 自定义模型名并逐行过滤疑似密钥；`doctor` 为旧版 `codex-cli` 保留自定义参数，文档同步补清 `--offline` 与 `caps` 主目录安全边界；`diag` 识别全部 72 个目录客户端名称。请同步升级单独安装的[全局命令行](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.18/docs/CLI-REFERENCE.zh-CN.md#caps)。
- **从 0.9.0–0.9.5 直接升级？** 请先核对[订阅地址和官方余额的变化](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.18/docs/INSTALL.zh-CN.md#更新)，保留当前版本的 `.tgz`。即使开着自动更新，也需要点一次「更新」。如果更新中断或提示版本不一致，请先[装回原包](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.18/docs/TROUBLESHOOTING.zh-CN.md#更新后插件不见了)。

### English

**Keep hand-picked routes across windows, speed up and harden Official Balance records, and improve narrow-window, zoom, DST, gateway, and CLI reliability.**

- Manual route picks merge per session under the settings lock with timestamped auto revocations so concurrent DSH windows no longer overwrite each other on restart. The pick cap expands to 2,000 sessions with deleted-first over-cap eviction while keeping `picks.json` backward-compatible; account database reads run in a single read-only snapshot transaction and incomplete reads no longer wipe custom picks.
- The paid-step ledger adds an incremental in-memory index, `Hash.copy()` running digests, and same-inode tail-sync so 50k-entry histories avoid repeated full-file reloads while remaining byte-for-byte compatible with 0.9.15 rollback. Atomic temp writes add random suffixes with `EEXIST` retries, and startup safely prunes dead-PID stale temp files.
- When an outright HTTP refusal on Official Balance (such as `429`) hits a busy payment lock while releasing the mark, Smart Flash retries briefly in memory with a per-mark timestamp token, ends conservatively as busy if contention persists, and flushes before redo without ever deleting another window’s newer charge. Statusless transport failures remain fail-closed to prevent duplicate charges.
- Bailian Personal `429 insufficient_quota` per-minute rate limits use short backoff retries instead of resting until UTC+8 midnight while confirmed billing refusals and sustained exhaustion still pause without pay-as-you-go. Reopening a legacy Team or unsupported plan with a mismatched URL or removed provider now states directly that the plan is unsupported while keeping disable and remove available.
- Plan summaries note unverified peak-hour rules by model without contradicting NanoGPT’s six confirmed all-day 1× `v4-flash-latest` variants. MiMo SGP (`token-plan-sgp`) and AMS (`token-plan-ams`) show distinct outer notes, English UI labels Chinese-only overseas links, company root domains (`aliyun.com`, `baidu.com`, `tencent.com`, `volcengine.com`, `mi.com`) cannot be saved as custom chat endpoints, and concatenated `阶跃stepplan` search finds StepFun plans.
- After sleep without a focus event, new-chat forecasts older than two minutes hide immediately with zero extra polling or upstream checks. Evicting one of two same-millisecond receipts from the 30-item list keeps surviving open details intact. Recovery times at 6+ days or on the same weekday use month-day, times crossing a DST offset within 24 hours append a compact `UTC±H` tag (in recovery, reset, queued countdowns, and gateway refusals), and cross-year manual-pick notes include the full year.
- At 280 px, fault status lines put the fault word first and clipped labels reveal full text on hover; at 300%–400% zoom or short viewports, the panel footer scrolls with the body to reclaim reading space and scrolls any focused footer control into view cleanly; interactive targets and disclosure summaries meet a 24 px minimum height with unique route/account/time/version accessible names; `Shift+Tab` steps cleanly through panel links; and DSH 0.4 native Settings navigation confirms the target section opened across all entry points while menu fallback stays scoped inside the Settings dialog.
- The local gateway drains unauthorized 3–10 MB bodies within strict bounds before returning `401`, supports read-only `limit`, `after_id`, and `beta=true` parameters on `GET /v1/models`, and maps `ORIGIN_DENIED`, `PROXY_DENIED`, `NOT_FOUND`, `INVALID_TARGET`, and `INVALID_REQUEST` to exact sanitized bilingual hints.
- `smart-flash scan` and `diag` isolate single unreadable folders, separate outside-`$HOME` paths from real in-home `unsafe-link` findings, stream configs past 256 KiB up to a safe cap, and handle UTF-16 LE/BE BOM configs consistently with `doctor`. `status` accepts legitimate mixed-case multi-segment, slash-path, and `-hf-`/`-ak-` custom model IDs while filtering credential-like rows individually; `doctor` keeps custom flags for legacy `codex-cli` and documents `--offline` and `caps` `$HOME` boundaries; `diag` lists all 72 catalog client names. Update any separately installed [global CLI](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.18/docs/CLI-REFERENCE.md#caps) too.
- **Upgrading directly from 0.9.0–0.9.5?** Review the [subscription URL and Official Balance changes](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.18/docs/INSTALL.md#update) and keep the current `.tgz`. Click **Update** once even with auto-update on. If the update is interrupted or the versions differ, [restore the previous package](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.18/docs/TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update).

## [0.9.15] - 2027-01-01

### 中文

**粘贴服务商网址查套餐，保存前核对账号能在哪用。新对话赶上高峰时，先看预计扣多少套餐额度。**

- 试试 `opencode.ai`、`ollama.com/settings/keys` 或 `https://ollama.com/v1`。搜索在本机完成。网站链接用来找套餐，已收录的 API 地址可以直接匹配到具体接口。也可以用「自定义」填写自己的 HTTPS 接口。
- 复制 DSH 账号时，先看「新账号配置」里的地址、协议和首个模型。若新账号只能存到 DSH，填密钥前就会说明。原来填的是网站首页且只有一个匹配的推荐配置时，可点「改用推荐配置」。切换时会清空未保存的密钥。
- 删除自定义账号后，如果密钥还留在 DSH，新账号会跳过占用的编号，保留原密钥。没有收到保存确认时，面板会提示核对或只补上缺失的一步。
- 百炼 Coding Plan、Token Plan 个人版和团队版分开提示。复制旧团队版配置后，先到百炼控制台核对密钥所属的套餐。Smart Flash 仅支持个人版 Token Plan，不会替你选中沿用团队版编号的副本。
- 保存后如果「去确认」仍指向旧账号，等列表刷新再点「重新核对」。付款条件由你逐个账号确认。旧版里无法核实计费的团队版和方舟线路可以关闭或移除。
- 阶跃国际区账号通过预付费核验后才能使用。如果首次添加没通过，且能核实本次新增的账号和密钥，可以点「撤销这次添加」移除两者。
- 移出自定义订阅的最后一个账号前，会提醒你指定这条线路的会话将切回「自动」。原来的 DSH 账号和密钥仍保留。
- 同一接口绑定多个账号时，「上次回答」和「最近的请求」会显示实际应答的账号。改名或移除后保留原名。如果多条旧回执都可能对应这次回答，只有名称一致时才显示该名称。模型名按发送时的随装目录核对。
- 新对话预计会用双倍套餐额度时，「自动」会在发送前提示。休眠后重新核对本地时间，更新下一次忙闲切换的时刻。节假日规则没核实时会标明。
- 「最近的请求」显示平时、高峰或跨时段扣额估算。同一毫秒里的多笔请求分别列出，刷新或筛选时展开的明细跟着原请求。换线后仍失败时，回执会注明先前的拒绝。
- 官方余额发送前会核对其他窗口的付款记录。若上次写入意外中断，重启后会尝试恢复。记录缺失或无法核实时，官方余额暂停，可用订阅仍能接手。先发往官方、换线后又断流时，会提示继续生成可能再次扣费。
- 订阅用完时，若你已经允许使用官方余额，Smart Flash 会短暂等待其他窗口写完付款记录，再核对是否能切换。等待时可以停止生成。如果仍提示正忙，请先查看其他窗口是否已收到回复。
- 更新完成后请完全退出所有 DSH 实例再重开，避免旧窗口沿用过时的付款记录。新版线路库请用保存它的版本打开。
- `smart-flash doctor` 支持中文检查结果。限流命令保留无法识别的新版文件和扩展字段的数值精度，重置损坏文件前先备份原件。请同步升级单独安装的[全局命令行](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.15/docs/CLI-REFERENCE.zh-CN.md#caps)。
- **从 0.9.0–0.9.5 直接升级？** 请先核对[订阅地址和官方余额的变化](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.15/docs/INSTALL.zh-CN.md#更新)，保留当前版本的 `.tgz`。即使开着自动更新，也需要点一次「更新」。如果更新中断或提示版本不一致，请先[装回原包](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.15/docs/TROUBLESHOOTING.zh-CN.md#更新后插件不见了)。

### English

**Paste a provider URL to find a plan, check where the account will work, and see when a new chat is likely to use double quota.**

- Try `opencode.ai`, `ollama.com/settings/keys` or `https://ollama.com/v1`. Search runs locally. A web page helps you find a plan. A listed API URL narrows the results to that endpoint. You can still enter your own HTTPS endpoint under **Custom**.
- Before copying a DSH account, check the endpoint, protocol and first model under **New account settings**. The form tells you before you enter a key if it can only save the account in DSH. If a saved website matches one preset, choose **Use preset**. Switching clears the draft key.
- If a deleted custom account left a key in DSH, a new account skips that number and leaves the key intact. If a save goes unconfirmed, the panel prompts you to check the account or finish the missing step.
- The form distinguishes Bailian Coding Plan from Personal and Team Token Plans. If you copy an older Team setup, check your key in the Bailian console. Smart Flash supports only Personal Token Plan keys and leaves copies with Team IDs unselected.
- If **Confirm** points to an older account after a save, wait for the list to refresh and click **Check again**. You choose whether to accept billing terms for each account. You can disable or remove old Team and Ark routes whose billing cannot be verified.
- Step Plan Global stays off until it passes the prepaid check. If the first check fails and Smart Flash can verify the new account and key, **Undo add** removes both.
- Before you remove the last account on a custom subscription route, a reminder explains that chats pinned to it will switch back to **Auto**. The account and key stay in DSH.
- When several accounts share an endpoint, **Last reply** and **Recent requests** show which account answered. Renamed and removed accounts keep their original names. If several older receipts could match, Smart Flash shows a name only when they agree. Model IDs are checked against the catalogs installed at send time.
- **Auto** warns before you send if a new chat is expected to use double quota. Local schedules catch up after sleep and show the next rate change. Unconfirmed holiday rates are marked.
- **Recent requests** estimates quota use during standard hours, peak hours or both. Requests in the same millisecond stay separate, and open details stay with the request as you refresh or filter. If a switch also fails, the receipt mentions the earlier rejection.
- Before using Official Balance, Smart Flash checks for payments recorded by other windows. After an interrupted write it tries to recover on restart. If it detects a missing or unreadable record, it pauses Official Balance. Available subscriptions can still take over. If a reply breaks after switching away from Official Balance, you’ll see a warning that continuing may cost extra.
- When your subscription runs out and you have allowed Official Balance, Smart Flash briefly waits for other windows to finish writing payment records before checking whether it can switch. You can stop generation while it waits. If the record stays busy, check your other windows for a reply before retrying.
- Once the update finishes, quit and reopen all DSH instances so older windows stop using stale payment records. Open newer route databases with the version that saved them.
- `smart-flash doctor` can now report checks in Chinese. Limit commands leave unsupported files intact, preserve precise numbers in extensions and back up damaged files before a reset. Update any separately installed [global CLI](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.15/docs/CLI-REFERENCE.md#caps) too.
- **Upgrading directly from 0.9.0–0.9.5?** Review the [subscription URL and Official Balance changes](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.15/docs/INSTALL.md#update) and keep the current `.tgz`. Click **Update** once even with auto-update on. If the update is interrupted or the versions differ, [restore the previous package](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.15/docs/TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update).

## [0.9.9] - 2026-12-31

### 中文

**在 ⚡ 首页就能看到 Go 和 Ollama 的套餐扣额倍率，以及本地几点进入高峰或恢复平时。**

- 面板开着时会刷新时段。跨午夜会写出日期，资料过期后不再预告。腾讯 TokenHub 的节假日规则尚未核实，相关时段的回执不再估算扣额，自动避峰仍按可能加倍处理。
- 在「加账号」的搜索框里贴入有效的 HTTPS 接口地址，再选「用自定义配置添加」，无需重贴。已编辑的草稿会保留，识别到套餐时仍由你选择。请把密钥单独填在密钥栏，地址路径中疑似令牌的值会被拦下。
- 加完百炼等需要确认付款条件的账号，可从保存结果直接前往该账号的确认项。如果账号还没显示，稍后点「重新核对」。在其他窗口删除、换绑或更换密钥后，请先核对最新配置。付款条件仍由你勾选。
- 「最近的请求」里，勾选计入辅助请求后，Ollama 剩余额度试算会纳入可确认属于同一账号、同一型号的标题和摘要用量。对话被拒绝、取消或结果未知时，首页显示「上次对话请求」。
- **从 0.9.0–0.9.5 直接升级？** 请先核对[订阅地址和官方余额的变化](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.9/docs/INSTALL.zh-CN.md#更新)，保留当前版本的 `.tgz`。即使开着自动更新，也需要点一次「更新」。如果更新中断或提示版本不一致，请先[装回原包](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.9/docs/TROUBLESHOOTING.zh-CN.md#更新后插件不见了)。

### English

**See how much plan quota Go and Ollama use right now and when peak hours start or end in your time zone.**

- The ⚡ home panel refreshes while open, shows the date across midnight and stops predicting changes when the schedule expires. Tencent TokenHub receipts skip estimates during unconfirmed holiday peaks. Peak avoidance still treats them as potentially double.
- Paste a valid HTTPS endpoint into the account search box and switch to custom setup without pasting it again. Your edits are kept, and you choose whether to use a suggested plan. Put your key in the separate key field. Smart Flash rejects suspected tokens in the URL path.
- After saving an account that requires billing consent, such as a Bailian plan, go straight to its checkbox. If the account has not appeared yet, select **Check again**. A change to the account or its key in another window requires another check. You still decide whether to accept.
- Turn on auxiliary requests under **Recent requests** to include verified titles and summaries for the same account and model in your Ollama allowance estimate. Rejected, cancelled and unknown outcomes appear under **Last chat request**.
- **Upgrading directly from 0.9.0–0.9.5?** Review the [subscription URL and Official Balance changes](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.9/docs/INSTALL.md#update) and keep the current `.tgz`. Click **Update** once even with auto-update on. If the update is interrupted or the versions differ, [restore the previous package](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.9/docs/TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update).

## [0.9.7] - 2026-12-31

### 中文

**打开「本会话」，看看 Ollama Cloud 本期剩余额度在闲时和高峰各能用多少 token。**

- 在「最近的请求」里展开「订阅对话」。当面板读到本期剩余美元额度，且当前账号有至少两条可核算的 Flash 对话请求时，就会按本次对话的输入、缓存和输出比例试算。共享额度只算一次，换绑前的请求不计入新账号。也可以手填美元额度，比较 OpenCode Go 和 Ollama Cloud 的用量。

- **旧版 OpenCode Go 或 Ollama Cloud 地址有冲突时，「自动」不会改扣官方余额。** 如果已启用的订阅地址末尾有多个斜杠，或模型单独填写的地址与套餐冲突，其他正常订阅仍能用。请先[核对地址](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.7/docs/TROUBLESHOOTING.zh-CN.md#账号)，修好后点「刷新用量」。修好或停用有问题的订阅后，自动选路恢复原有余额设置。手选官方仍可能扣费。
- 从 0.9.0–0.9.5 升到 0.9.7 或以后时，即使开着自动更新，也要点一次「更新」。从 0.9.0–0.9.3 升级前还请保留当前安装包，关掉占用插件目录的终端和编辑器。更新时保持 DSH 运行，装好后完全退出所有 DSH 再重开。
- 在「加账号」里搜索服务商，若有多个套餐或地区，由你选定。可以复用 DSH 保存的账号，也可以把推荐地址和模型带到「自定义」。查到用量后，面板会提醒你还没有发送对话。保存中断后，重新打开先核对已完成的步骤。撤销已有账号的接入会保留原账号和密钥。
- 同一份密钥配置了多条线路时，共享的名额和限流不会重复计算。短时限流后，符合条件的前台对话会等订阅恢复一次，再考虑已开启的余额。
- 在两个窗口同时修改账号时，如果其中一个窗口的换绑没能保存，给新账号填写的名称和重置日也不会落到旧账号上。请先重新读取账号，再修改。
- 长消息遇到上下文超窗，下一条仍很长时，自动选路会尝试可用的大窗口订阅。DSH 0.4 压缩对话可能丢掉整条原文，输入框上方会提示哪些小窗口账号会影响这次压缩。
- 「最近的请求」区分「输出上限」与「超出上下文窗口」，列出发送时间、账号和使用余额的原因。多窗口共用的统计避免重复补算，写不进去会提示「统计未保存」。

### English

**Open This chat to see how many tokens your remaining Ollama Cloud allowance could cover at peak and off-peak rates.**

- Expand **Subscription chat** under **Recent requests**. With a fresh dollar reading and at least two eligible Flash chat requests for the current account, Smart Flash estimates tokens from this chat’s mix of input, cache reads and output. Shared allowances appear once. Changing accounts excludes requests from the previous binding. You can still enter a dollar amount to compare OpenCode Go and Ollama Cloud.

- **Auto stops using Official Balance if an enabled OpenCode Go or Ollama Cloud account has extra trailing slashes or a conflicting model URL.** Other working subscriptions remain available. [Check the URL](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.7/docs/TROUBLESHOOTING.md#accounts) and refresh usage after correcting it. Fixing or disabling the affected account restores your balance preference. Choosing Official Balance manually can still incur charges.
- Upgrading from 0.9.0–0.9.5 to 0.9.7 or later requires one click on **Update**, even with automatic updates on. If you use 0.9.0–0.9.3, keep the current package and close terminals and editors using the plugin folder first. Keep DSH open during the update, then quit and reopen every instance.
- **Add account** asks you to choose when a provider has several plans or regions. Link a saved DSH account or copy a preset URL and model into **Custom**. Checking usage sends no chat message. Reopen an interrupted setup to check what was saved. Undoing a link keeps the original account and key.
- Routes sharing the same key now share available slots and rate limits. After a brief rate limit, an eligible foreground chat waits once for the subscription before considering an enabled balance.
- When two windows edit the same account and a provider change fails, the name and reset day you entered for the new provider no longer get saved to the old one. Reload the account before editing again.
- After a context rejection, Auto can choose a larger available subscription for your next long message. On DSH 0.4, a warning above the composer identifies smaller windows that could cause earlier messages to drop out during compaction.
- Under **Recent requests**, you can tell an output limit from a context rejection and check the send time, account and reason for using the balance. Multiple DSH windows avoid importing the same usage twice. **Usage not saved** warns you if the totals cannot be written.

<!-- manual -->

## [0.9.5] - 2026-12-30

### 中文

**用最近的对话试算同一份套餐额度在闲时和高峰各能用多少 token。断开工具时，也能看清哪些设置保留了。**

- 在 ⚡ 面板的「最近的请求」里展开「订阅对话」。同一套餐、同一型号有两条可核算的 Flash 对话请求后，填入以美元计的套餐额度，就能比较两个时段的总 token 数。目前支持 OpenCode Go 和 Ollama Cloud。请填可用额度，实付月费可能与它不同。
- 默认只算对话。勾选辅助请求，可以把同套餐、同型号的标题和摘要等也算进去。命中数缺失时按未命中估算，另标有多少条用了这一假设。试算只用最近 30 条记录里的计数，改数字不会发请求或改付款设置。
- 面板会标出当前时段和下一次切换的本地时间。收起再展开时，额度和勾选项还在。关闭面板或切换对话后重置。
- 若订阅对话曾被拒，或额度用完后还没读到新用量，自动选路可能用到已开启的官方余额。面板会在发送前提醒。重存密钥后不再显示旧余量，迟到的回复按发送时的账号配置统计。
- 改了账号地区时，面板会提示如何重新接入。停止排队后不再提示会自动发送。改用其他模型时，面板会标明哪条是上次的智能订阅回复。
- Zed 开启图片输入时保留配置注释。OpenClaw 保留相邻设置的位置。旧版本改过的配置如果与接入记录不符，「检查」会提示核对。断开时撤销访问权，保留无法确定归属的条目，并说明文件位置。
- **从 0.9.0–0.9.3 升级前，请保留当前版本的安装包，关闭占用插件目录的终端和编辑器，再点「更新」。** 即使开启自动更新，这些版本也会先请你确认。更新时保持 DSH 运行，装好后完全退出所有 DSH 再重开。若要退回旧版，请先在新版断开已接入的工具。
- 从本版向后更新时，若安装记录已变、旧版文件仍完整，面板可用本机核对过的原包修复记录。若从 0.9.4 升级时中断，或插件已经消失，请先按[恢复步骤](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.5/docs/TROUBLESHOOTING.zh-CN.md#更新后插件不见了)装回原包，再更改其他插件。

### English

**Use recent chat usage to compare off-peak and peak token totals for a plan allowance. When you disconnect a tool, see which settings remain.**

- Expand **Subscription chat** under **Recent requests** in the ⚡ panel. After two eligible Flash chat requests on the same plan and model, enter an allowance in US dollars to compare total tokens. This works with OpenCode Go and Ollama Cloud. Use the allowance available to you, which may differ from the monthly fee.
- The estimate starts with chat requests. You can include titles, summaries and other background work for the same plan and model. Missing cache counts are treated as misses, with the affected sample count shown. The estimate uses counters from up to 30 recent requests. Editing the amount sends no requests and leaves billing settings unchanged.
- See the current rate and the next change in local time. Collapsing the section keeps your amount and checkbox selection until you close the panel or switch chats.
- If a subscription refused a chat or needs a fresh reading after running out, Auto can use an enabled Official Balance. The panel warns you before sending. Saving a key clears the previous quota reading. Late replies count toward the account settings in use when you sent the request.
- If you change regions, the panel explains how to reconnect. It no longer promises to resend a stopped message. When another model is selected, the last Smart Subscription reply is labelled separately.
- Enabling image input preserves Zed comments and the position of neighboring OpenClaw settings. **Test connection** warns if the settings no longer match the connection record. Disconnecting revokes access and identifies entries left in place when ownership is uncertain.
- **Before upgrading from 0.9.0–0.9.3, save the current package and close terminals and editors using the plugin folder before clicking Update.** These versions ask you to confirm even with automatic updates enabled. Keep DSH open during the update, then quit and reopen all instances. Disconnect tools in the newer version before rolling back.
- For updates starting from this version, the panel can restore the installation record from a verified local backup if the earlier files are intact. If an update from 0.9.4 was interrupted or the plugin is missing, follow the [recovery steps](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.5/docs/TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update) to reinstall the original package before changing other plugins.

## [0.9.4] - 2026-12-30

### 中文

**DSH 里已有的账号可以直接接入。发完消息，能看到实际使用的账号、模型和计费时段。**

- **点「更新」前，先关闭占用插件目录的终端和编辑器，保留当前版本的安装包。** 从 0.9.0–0.9.3 升级需要你点击确认。旧版遇到文件占用时，更新可能中断并留下不完整的插件。
- 从本版向后更新时，Smart Flash 会提前核对新旧安装包并在本地保留副本。Windows 如果不能替换插件目录，会先停下来提示你。运行版本与 DSH 记录不一致时会给出恢复步骤。
- **升级后请完全退出所有 DSH 窗口再重开。** 百炼个人版以前只填过密钥、没填接口地址的账号，现在沿用 DSH 内置地址。请在「管理线路和账号」重新确认一次付款条件。
- 「加账号」提供三种入口。有兼容账号就选「已有账号」，不用再贴密钥。新账号从「推荐配置」选服务商和套餐，查看地址、模型、价格与条款。需要自己填地址时选「自定义」。
- 改选服务商、地区或地址会清空未提交的密钥。输错后可以只改对应账号的密钥。中途关掉弹窗再打开，之前选好的分组和用途会保留。撤销接入会保留原有 DSH 账号。
- 百炼和小米 MiMo 个人版可以沿用本机 DSH 的模型列表。套餐没有 Flash 1214 时，按提示手选支持的型号。千帆个人版尚未核实支持 1214。升级保留原设置，套餐含 Flash 1017 时可手动选用。
- 展开「最近的请求」可查看发送时段、避开忙时换账号的原因，以及随版本提供的单价、倍率和资料日期。资料过期或相互矛盾时不显示估算金额。实际扣费以服务商账单为准。
- 连接工具前会列出准备修改的配置。断开 VS Code 或 Nanobot 时保留原有模型和共用设置。若准备退回旧版，请先在新版断开这些工具，再回退并重新连接。
- 多个窗口同时尝试用官方余额发送同一步时，没有发出请求的窗口会提示核对另一窗口的回复。它不会把账号误判为故障。修复了多个命令行进程同时修改并发上限时可能丢失设置的问题。

### English

**Link an account you already use in DSH. After a reply, check which account, model and billing window the request used.**

- **Before clicking Update, close terminals and editors using the plugin folder and keep your current package.** Versions 0.9.0–0.9.3 will ask you to click Update. A locked file can leave those versions partially installed.
- For subsequent updates, Smart Flash verifies both packages first and stores local copies. On Windows it stops if the folder cannot be replaced. The panel explains recovery when the running version differs from the source recorded by DSH.
- **Quit all running copies of DSH after updating, then reopen them.** Bailian Personal accounts saved without a base URL now use the address built into DSH. Confirm the billing terms once more in Manage routes & accounts.
- Open Add account and choose Saved to link a compatible DSH account without entering its key again. For a new account, choose Presets to review the provider, plan, endpoint, model and pricing. Use Custom to enter your own endpoint.
- Changing the provider, region or endpoint clears an unsaved key. Correct a rejected key on its original account. Reopening an unfinished setup keeps your routing and sharing choices. Undoing a link keeps the existing DSH account.
- Bailian and Xiaomi MiMo Personal can use the model list installed with DSH. If Flash 1214 is unavailable, pick a supported model as prompted. Flash 1214 support on Qianfan Personal is unconfirmed. Choose Flash 1017 manually if included. Your saved settings stay in place.
- Expand a recent request to see when it was sent, why a route changed to avoid peak hours, and the bundled rates, multipliers and reference date. Smart Flash omits estimates when rates conflict or expire. Check your provider’s bill for actual charges.
- Review the settings a tool connection will change before you connect. Disconnecting VS Code or Nanobot preserves existing models and shared settings. Before rolling back, disconnect these tools in the new version and reconnect them after the downgrade.
- When two windows try the same step on Official Balance, the window that held back tells you to check the other one. The account stays available. Concurrent command-line changes to account limits no longer overwrite each other.

<!-- manual -->

## [0.9.3] - 2026-12-29

### 中文

**ZenMux 能查两个时段的用量，阶跃星辰国际区预付费账号可以接入。修复了多款工具在首次启动和升级时连不上网关的问题。**

- **同时开着多个 DSH 时，更新完成后请全部退出再打开。** 共用设置的窗口会在发送前重新核对账号和付款来源。在一个窗口关闭账号、关掉官方余额或取消额外计费确认，其他已更新的窗口也会停用它。
- 修复了阶跃星辰中国区在查不到有效个人套餐时仍可能发出请求的问题。换密钥后会重新查验，查量失败或读数超过两分钟时暂停发送。
- 系统时间往回调后，阶跃星辰中国区和小米 MiMo 海外账号会重新查量，不用等时钟追上原来的时间。
- 在一个窗口关掉「缓存保温」，其他窗口里的对话也会停止续缓存。即使很快又打开，其他窗口先前排好的保温请求也会取消。继续对话后，才会为新一轮安排保温。
- 另一个窗口换了账号，旧窗口还没填完的名字和上限不会写到新账号上。改分配比例、并发上限和重置日也会保留其他账号的设置。
- 网关收到完整回答后，即使用量数字有误，也会把回答交给工具，避免工具因报错重复请求。分多次返回的缓存命中数也不会再重复计入输入。
- 在 ZenMux 账号卡片单独添加管理密钥，可看 5 小时和 7 天用量。对话仍用订阅密钥。请先在 ZenMux 关掉 Extra Usage，再在卡片上确认。
- 阶跃星辰国际区 Step Plan 仅在查验为预付费且你确认后启用。插件能查账号类型，查不到套餐余量。
- 授权记录缺失时，面板和对话会提示怎样重新确认。升级时如果保存失败，重启后仍会保留原来的付款选择。
- 添加账号时，换供应商会清空还没提交的密钥。第一次输错后可以直接重试，已经关闭的线路会保持关闭。
- 网关会区分端口不可用和设置文件读写失败。修复了端口被占用时立即关掉网关可能导致的报错。
- 修复 Zed 打不开模型列表、Octofriend 首次启动缺少姓名、mini-SWE-agent 缺少上下文窗口的问题。Hermes 的配置锁不会再挡住接入和断开，独立安装的 Docker Agent 也能启动。
- Docker Agent、OpenClaude 和 mini-SWE-agent 的旧 Gemini 连接已停用。请断开旧连接，改用 Chat、Responses 或 Messages。其他 Gemini 工具不受影响。

### English

**See ZenMux usage in two windows and connect prepaid StepFun Global accounts. Several tools now connect successfully on first launch and after upgrades.**

- **If you run multiple instances of DSH, quit all of them after the update finishes, then reopen them.** Updated instances that share settings recheck the account and payment source before sending. Disabling an account or Official Balance, or withdrawing a billing confirmation, takes effect across those instances.
- Fixed a case where StepFun China could receive requests without a verified personal plan. Switching keys now triggers a new check. Requests pause if the check fails or the last reading is over two minutes old.
- After the system clock moves back, StepFun China and overseas MiMo accounts recheck their quota without waiting for the clock to catch up.
- Turning off Cache keep-warm in one window stops chat refreshes in other windows. Turning it back on right away cancels their old schedule. A new turn in those chats can start a fresh schedule.
- A name or limit you started typing stays with the original account if another window replaces it. Changes to ratios, concurrency limits and reset dates preserve settings for other accounts.
- The gateway delivers complete answers even when the provider reports inconsistent token counts. This prevents clients from retrying a successful request. Cache hits reported across multiple updates are counted once.
- Add a separate management key on a ZenMux account card to see 5-hour and 7-day usage. Keep the subscription key for chat. Turn off Extra Usage in ZenMux before confirming the account.
- StepFun Global requires a verified prepaid account and your confirmation. Smart Flash can check the account type but cannot read the remaining plan credits.
- The panel and chat explain how to restore missing payment approval. If an upgrade cannot save a change, a restart preserves the original payment choice.
- Switching providers clears the unsaved key. If the first key is rejected, retrying with a new one keeps the existing link and respects any later switch-off.
- The gateway distinguishes unavailable ports from settings errors. Fixed an error when stopping the gateway while it was trying to open a busy port.
- Fixed the missing model list in Zed, the missing name on first launch in Octofriend and the missing context window in mini-SWE-agent. The Hermes lock file no longer blocks setup or removal. Standalone Docker Agent installations can now launch.
- Old Gemini connections for Docker Agent, OpenClaude and mini-SWE-agent are disabled. Disconnect and reconnect using Chat, Responses or Messages. Other Gemini clients are unaffected.

## [0.9.2] - 2026-12-29

### 中文

**Claude Code 和 Codex 的交互对话也能保温。面板可以按工具查看用量和缓存命中率，还能查到各个工具用过哪些账号。**

- 修复同时运行两份 DSH 时，整理本地扣费记录可能漏掉另一个进程刚写入的记录、同一步可能重复申请官方余额的问题。如果同时运行多份 DSH，请全部升级后彻底退出再重开，让每个进程都使用新的记账方式。
- 如果自定义订阅绑定或官方余额的付款来源记录损坏，Smart Flash 会停用受影响的线路，不再根据当前设置猜测原有授权。恢复文件访问后重启 DSH，或核对后重新确认。
- 打开缓存保温后，用 OpenCode Go 的 Claude Code 和 Codex 长对话可以在空闲约 30、60、90 分钟时各续一次。需要至少 16,000 个输入 token，而且你已经回来追问过。每次保温会占用订阅额度。一次性命令和脚本不保温。
- 在闪电面板点「本月命中缓存」，或者到「给其他编程工具用」下方，分别查看今天和本月的输入、输出和缓存命中。展开工具可以查看账号明细。金额按参考价折算，实际扣款以服务商账单为准。
- 现在有 41 款工具可以点「接好」，其中 35 款写入配置，6 款生成启动文件。另有一份通用 SDK 模板。更新了 OpenCode、Hermes 和 VS Code Copilot 的接入设置，保留你手工改过的内容。
- 支持 Venice.ai、百炼和千帆个人版 Token Plan、ZenMux Builder Plan，以及小米 MiMo 个人版的新加坡和阿姆斯特丹地区。订阅、地区和用量查询的限制见[订阅说明](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.2/docs/PROVIDERS.zh-CN.md)。
- MiniMax、腾讯云、百炼、千帆和 ZenMux 需要在账号卡片上确认计费设置。换密钥、换服务商或停用后重新启用时要再次确认。给外部工具用的账号只能走订阅。
- 在 DSH 0.4 中，切换默认模型时会保留所选的思考强度。读到较新版本的配置时，会保留原文件。

### English

**Eligible Claude Code and Codex chats can now stay warm. View token use, cache hits and accounts for each tool in the panel.**

- Fixed a case where two DSH processes could lose each other’s billing records or request Official Balance twice for the same step. If you use multiple instances, update all of them, then fully quit and reopen each one to activate the shared journal lock.
- If Smart Flash cannot read a saved subscription link or Official Balance payment source, it pauses the affected route. Restore file access and restart DSH, or check and approve the route again.
- With cache warming enabled, interactive Claude Code and Codex chats on OpenCode Go can refresh after about 30, 60 and 90 idle minutes. A chat needs at least 16,000 input tokens and a follow-up from you. Refreshes use subscription quota. One-shot commands and scripts are excluded.
- Open the monthly cache total in the lightning panel or look below the tool list for today’s and this month’s usage. Expand a tool to see the accounts it used. Dollar values are estimates. Check your provider’s bill for charges.
- The panel can connect 41 tools. It updates configuration files for 35 and creates launchers for 6. A separate SDK template covers your own scripts. OpenCode, Hermes and VS Code Copilot get updated settings while retaining manual edits.
- Added Venice.ai, personal Bailian and Qianfan Token Plans, ZenMux Builder Plan and the Singapore and Amsterdam regions of Xiaomi MiMo Personal. See the [plan guide](https://github.com/Frogjiangs/dsh-smart-flash/blob/v0.9.2/docs/PROVIDERS.md) for quota, region and model restrictions.
- Confirm billing settings on the account card for MiniMax, Tencent Cloud, Bailian, Qianfan and ZenMux. Changing the key or provider, or re-enabling the account, requires confirmation again. External tools use subscriptions only.
- DSH 0.4 keeps the selected reasoning effort when switching the default model. Configuration files from newer versions are preserved.

## [0.9.1] - 2026-12-28

### 中文

**接上的编程工具能直接给模型看图片了；Codex 的子代理、目标和提问可用；停用插件后新对话自动换回原订阅模型。**

- 新增：接上的编程工具现在可以直接贴图或让工具读图给支持看图的模型（如 Flash 1214），工具的看图设置会自动写好，没改过的旧连接也会自动更新；单次请求上限提高到 64 MB，服务商拒收单张坏图或不支持的格式时只跳过那一张，对话照常继续。
- 新增：Codex 接上以后，子代理、目标（`/goal`）和计划模式里的提问都能用了。自带的联网搜索仍然用不了，说明里写了怎么外接一个。没改过的旧设置会自动换成新的。
- 修复：Claude Code、OpenCode、Gemini CLI 读到 PDF 后不再导致整段对话报错。PDF 会换成一句说明，对话接着聊。
- 修复：Claude Code 的子代理、Gemini CLI 的压缩和读网页能正常用。
- 改进：停用、卸载或更新插件后，新对话自动换回你原来的订阅模型，重新启用再换回来。原来的模型可能扣费、未通过核验或已被删掉时不自动换，会告诉你在哪里选。
- 修复：电脑短时卡顿、休眠或同时打开两个 DSH 时，本机网关会自行恢复，关闭完成后也能正确回到已关闭状态，不再误报读写失败或卡在停止超时。
- 改进：联网搜索用不了时，工具里直接说明原因和替代办法。
- 改进：Hermes 里有哪几项设置还走别家，面板会列出来。
- 修复：外部工具偶尔收到一次“账号刚有变动”。额度读数刷新时不再拦下正要发出的请求。
- 修复：刚启用插件、还没重启 DSH 时，自动更新装不上。

### English

**Connected coding tools can show pictures to the model. Codex subagents, goals and questions work. New chats keep working after you disable the plugin.**

- Added: Connected coding tools can now paste or read images for models that accept them (such as Flash 1214), with matching tool settings written automatically and untouched older setups upgraded in place. The request limit is now 64 MB, and if a provider refuses a damaged or unsupported image, only that image is skipped so the chat keeps going.
- Added: Subagents, goals (`/goal`) and Plan mode questions work in a connected Codex. Its built-in web search still does not, and the manual shows how to add one. Settings you have not changed are updated by themselves.
- Fixed: Reading a PDF in Claude Code, OpenCode or Gemini CLI no longer breaks the rest of the chat. A short note takes its place and the chat goes on.
- Fixed: Claude Code sub-agents and Gemini CLI's compression and page reading work.
- Changed: After you disable, uninstall or update the plugin, new chats go back to your previous subscription model, and return to Smart Flash when you enable it again. If that model may charge you, is unverified or no longer exists, it is not switched back and you are told where to pick one.
- Fixed: The local gateway now recovers across brief system stalls, sleep or two DSH instances starting together, and settles cleanly to off once shutdown finishes instead of staying stuck on a stop timeout or read/write error.
- Changed: When web search is not available, the tool says why and what to do instead.
- Changed: The panel lists the Hermes settings that still use another provider.
- Fixed: External tools sometimes got "the accounts have just changed". A fresh quota reading no longer stops a request on its way out.
- Fixed: Automatic updates did not install until DSH had been restarted once after you enabled the plugin.

## [0.9.0] - 2026-12-28

### 中文

**点一下接好其他编程工具，重开 DSH 自动恢复；贴一个网址就能装，新版在面板里点一下就换好。**

- 新增：在面板里点「接好」，就能让 Claude Code、Codex、OpenCode 等工具用上同一批订阅，不用敲命令、复制令牌。「测一下」不用额度，「断开」会把写进去的一起删掉。
- 新增：有新版时 ⚡ 面板会提示，点一下就换好，一般不用重启。也可以打开空闲时自动更新。它会等你和外部工具都答完再动手。装的时候 ⚡ 会消失一会儿，自己回来后写一次「已更新到」哪一版。新版起不来就自己装回原来那版，也会告诉你。
- 新增：面板首页显示这个月命中了多少缓存、省了大约多少钱。点开能看近 7 天、每家各省多少、保温花了多少，以及换账号救回了几步。
- 新增：阶跃星辰中国区套餐和 Chutes 能跑对话。MiniMax M 和腾讯云个人版也能用了，要先在账号卡片里确认不会另外扣费，换密钥后要重新确认。
- 改进：额度用完、消息在排队时，输入框上方会写明几点恢复。加一个别家账号，这条消息会自己接着答。
- 新增：⚡ 面板底部能直接进到接工具的卡片，接好后显示接了几个、有没有在用。刚打开时如果还差一步，会告诉你差的是哪个开关。
- 新增：VS Code 里的 Copilot、Cline 命令行版、Open Interpreter、Deep Agents Code、jcode 和 Copilot CLI 也能点一下接好。
- 新增：重开 DSH 后，本机网关自己恢复，接好的工具接着用。你手动关掉的，会一直关着。
- 新增：在 DSH 的「添加插件」里贴发布页的网址就能安装，不用先下载文件。
- 新增：⚡ →「加账号」里能直接选 Command Code、Synthetic、NanoGPT 订阅和小米 MiMo 中国区个人版。接好第一家后，「加账号」一直留在 ⚡ 首页，没接的服务商不再占一张空卡片。
- 新增：`smart-flash` 能安全读写带注释和结尾逗号的 Zed 配置。以前遇到这种文件只会停下来，让你手动改。
- 改名：插件包从 `@personal/dsh-smart-flash` 改名为 `dsh-smart-flash`。旧版要先卸载、保留数据，再装新版。
- 改进：在 DSH 里说话，不再打断全部外部工具。没有空位时只让出一个请求，DSH 已经在用一个座位时，剩下的空位给外部工具。
- 改进：给其他工具用的同意改成按账号算。停用谁只停谁，新加的账号确认后才会用。
- 改进：外部工具用不了时，终端里直接写清原因和去哪里点，比如账号还没确认、额度几点恢复，不再只有一句“model unavailable”。设置里的网关卡片说的是同一句话。
- 改进：给其他工具用之前要关掉哪个超额扣费开关，现在写出了它在服务商网站上的名字。
- 改进：外部工具的同一段对话会留在同一个账号，不再来回换，丢掉缓存。
- 改进：插件更新后，没改过的工具配置会自动换成新写法，改过的不动。同一个文件夹里留最近 3 份备份。
- 改进：OpenCode Go 的缓存保温从每 4 分钟一次改成每 30 分钟一次，续命花的额度少了八成多。我们实测它的缓存歇半小时基本都在，歇 1 小时大约丢一成，歇 2 小时几乎都没了。别家还没量过，照旧。
- 改进：正在聊的对话，缓存保温从最长 4 小时改成 3 小时。再续下去，花的额度会超过把前文重读一遍。
- 改进：DSH 用英文时，插件的说明、模型名和报错也都是英文。
- 改进：面板变窄时，账号的状态、速度和排队数分行显示，不再挤在一起。
- 改进：主页、安装说明和其他文档重写，配图换成当前界面。
- 修复：服务商的报错里碰巧出现某个数字时，不再误判成“本月额度用完”。
- 修复：额度用完的账号，卡片会留在面板里并写明几点恢复，重置时间也写成平常的钟点。“本会话”的缓存统计不再漏掉 NanoGPT。
- 修复：设置文件坏了，会先另存一份再用默认值，不再悄悄盖掉。
- 修复：OpenCode 2.x 能正常打开了，以前给出的启动命令一跑就退出。Hermes、Mistral Vibe、nanobot、ZeroClaw 和 Nanocoder 打开就是 Flash，不用再选。
- 修复：在没改过设置的 Windows 上，照面板给的命令启动 Codex 会报“禁止运行脚本”，现在给的命令能直接跑。
- 修复：窗口小的模型（Kimi、GLM 等）接 Claude Code、OpenCode 这些工具，聊久了不再被服务商拒绝，会提前压缩前文。
- 修复：外部工具用得多了，网关的记录文件不再一直变大，也不再拖慢请求。
- 修复：一个账号本月用完时，外部工具会换到别的账号接着做，不再收到“25 天后再试”就停下。
- 修复：归档的对话不再继续保温。
- 修复：电脑睡醒后，外部工具说的第一句话不再报“没有可用账号”，也不会因此换掉有缓存的账号。
- 修复：Codex 0.180 里装了 MCP 工具时，第一句话不再报错。
- 修复：Claude Code 接 Kimi 这类没有思考开关的模型，不再直接报错退出。
- 修复：你原来就给 Claude Code、OpenCode、Cline、Continue 等工具配过别的服务时，用面板给的命令打开，对话、起标题和压缩前文都只走订阅，不会再悄悄花到你自己的服务上。断开后，工具照旧用回你原来的服务。
- 安全：Codex 保存终端环境时，不再把本机网关的令牌一起存进文件。
- 许可：从这一版起改成个人非商用许可，不许 AI 爬虫抓取或拿去训练。0.6.13 和更早的版本仍是 MIT。

### English

**One click connects other coding tools, and they keep working after DSH restarts. Paste one address to install, and update with one click in the panel.**

- Added: Click **Connect** in the panel to let Claude Code, Codex, OpenCode and others use the same subscriptions, with no commands or tokens to copy. **Test connection** uses no quota, and **Disconnect** removes what was written.
- Added: The ⚡ panel tells you about new versions and switches to them with one click, usually without a restart. You can also turn on automatic updates while idle. It waits until you and your external tools have finished. ⚡ disappears for a moment while it installs, then tells you once which version you are on. If the new version cannot start, the old one is put back and the panel tells you.
- Added: The panel's home view shows how much came from cache this month and roughly what that saved. Open it for the last 7 days, savings per provider, the cost of warming and the steps recovered by switching accounts.
- Added: StepFun Step Plan (China) and Chutes can now run chats. MiniMax M and Tencent Cloud Personal work too, once you confirm on the account card that nothing extra is billed. A new key needs a new confirmation.
- Changed: While a message waits for a used-up quota, a line above the composer says when it is back. Add an account from another provider and that message goes on by itself.
- Added: The bottom of the ⚡ panel leads straight to the card for connecting tools, then shows how many are connected and in use. If one step is missing after you turn it on, it names the switch.
- Added: Copilot in VS Code, the Cline command line, Open Interpreter, Deep Agents Code, jcode and Copilot CLI also connect in one click.
- Added: The local gateway comes back by itself when you reopen DSH, so connected tools keep working. If you turned it off by hand, it stays off.
- Added: Paste the address from the release page under **Add plugin** in DSH to install, with no file to download first.
- Added: Command Code, Synthetic, NanoGPT Subscription and Xiaomi MiMo CN Personal can be picked directly under ⚡ → **Add account**. That button now stays on the ⚡ home page after your first account, and providers you have not connected no longer take up an empty card.
- Added: `smart-flash` can safely edit Zed settings that contain comments and trailing commas. It used to stop and ask you to edit them by hand.
- Renamed: The package is now `dsh-smart-flash` instead of `@personal/dsh-smart-flash`. If you installed a package file, uninstall the old copy, keep its data and install once under the new name.
- Changed: Sending a message in DSH no longer interrupts every external tool. When no seat is free, only one request gives way. While DSH is using a seat, the other free seats go to external tools.
- Changed: You now allow accounts for other tools one by one. Disabling one stops only that one, and a new account is used only after you confirm it.
- Changed: When an external tool cannot be served, its terminal now says why and where to click, such as an account to confirm or the time your quota is back, instead of just "model unavailable". The gateway card in Settings says the same sentence.
- Changed: Before other tools may use an account, the panel now names the overage switch to turn off, as the provider's site calls it.
- Changed: A conversation from an external tool stays on one account instead of moving back and forth and losing its cache.
- Changed: After a plugin update, tool settings you have not touched move to the new format. Settings you edited are left alone. The 3 latest backups are kept in the same folder.
- Changed: OpenCode Go chats are kept warm every 30 minutes instead of every 4, which uses over 80% less quota. In our tests its cache nearly always lasted half an hour. About one in ten were gone after an hour, and nearly all after two. Other providers have not been measured and stay as they were.
- Changed: Chats are kept warm for up to 3 hours instead of 4. Beyond that, warming would use more quota than rereading the chat once.
- Changed: When DSH is in English, the plugin's description, model names and errors are in English too.
- Changed: In a narrow panel, account status, speed and queue length are on separate lines instead of squeezed together.
- Changed: Rewritten home page, install guide and docs, with screenshots of the current interface.
- Fixed: A number that happens to appear in a provider's error is no longer read as "monthly quota used up".
- Fixed: An account that has used up its quota keeps its card and says when it is back, and reset times are written as ordinary clock times. The cache figures for this chat no longer leave out NanoGPT.
- Fixed: A damaged settings file is now saved separately before defaults are used, instead of being overwritten silently.
- Fixed: OpenCode 2.x opens normally. The start command given before quit at once. Hermes, Mistral Vibe, nanobot, ZeroClaw and Nanocoder now open with Flash already selected.
- Fixed: On a Windows PC with default settings, the command shown for Codex failed with "running scripts is disabled". The command shown now works as it is.
- Fixed: With small-context models such as Kimi and GLM, long chats in Claude Code, OpenCode and other tools are compacted in time instead of being refused by the provider.
- Fixed: The gateway's record file no longer keeps growing and slowing requests down when external tools are used a lot.
- Fixed: When one account runs out for the month, external tools go on with another account instead of stopping at "retry after 25 days".
- Fixed: Archived chats are no longer kept warm.
- Fixed: After the computer wakes up, the first message from an external tool no longer fails with "no account available" or leaves the account that holds its cache.
- Fixed: Codex 0.180 no longer fails on the first message when MCP tools are installed.
- Fixed: Claude Code works with models that have no thinking setting, such as Kimi, instead of quitting with an error.
- Fixed: If Claude Code, OpenCode, Cline, Continue and others already had another service of yours, the command from the panel now keeps the whole conversation, its title and its summaries on your subscriptions. Nothing is charged to the other service behind your back. After you disconnect, the tool goes back to it.
- Security: When Codex saves the terminal environment, the local gateway token no longer goes into that file.
- License: From this version on, a personal, noncommercial license that also rules out collection by AI crawlers and AI training. Versions up to 0.6.13 stay under the MIT license.

## [0.8.0] - 2026-12-28

### 中文

**外部工具的请求重试时，先用刚空出来的正常账号。**

- 修复：外部工具的请求在重试时，如果刚好有一个正常账号空出来，现在会先用它，不再去试刚出过错的账号。

### English

**Retried requests from external tools use a healthy account as soon as one is free.**

- Fixed: When a request from an external tool is retried and a healthy account has just become free, that account is used first instead of one that failed a moment ago.

## [0.7.0] - 2026-12-28

### 中文

**中英文安装说明和排障手册，外部工具换账号更聪明。**

- 新增：中英文安装说明和排障手册。
- 新增：`--json` 输出的格式从这一版起固定，脚本可以放心依赖。
- 改进：外部工具的请求要换账号时，先挑最近没出过错的。

### English

**Install and troubleshooting guides, and smarter account changes for external tools.**

- Added: Install and troubleshooting guides in English and Chinese.
- Added: The format of `--json` output is fixed from this version on, so scripts can rely on it.
- Changed: When a request from an external tool has to move, accounts without recent errors are chosen first.

## [0.6.19] - 2026-12-28

### 中文

**25 个工具可以一条命令接入，新增扫描、移除、状态和诊断命令。**

- 新增：能一条命令写好配置的工具从 20 个增加到 25 个，新加 Zed、OpenClaw、nanobot、ZeroClaw 和 Aider。
- 新增：五个新命令：`scan` 看本机装了哪些工具，`remove` 撤掉写进去的配置，`status` 检查网关，`caps` 给单个工具设上限，`diag` 生成去掉隐私信息的诊断报告。
- 新增：四种终端的命令补全。
- 新增：网关面板能看到每个工具的连接状态、成功和失败次数，常见错误会给出处理办法。
- 新增：能读取 Kimi Code 套餐（中国区和全球区）的剩余额度。只读，不拿来跑对话。
- 修复：CodeBuddy 连接时被误拒，现在能正常使用。
- 修复：Junie 用 OpenAI Responses 接口时反复重试。
- 修复：用 Responses 接口时，个别工具会为一个问题重复发很多次请求。

### English

**One-command setup for 25 tools, plus scan, remove, status and diagnostics.**

- Added: One-command setup grew from 20 to 25 tools, adding Zed, OpenClaw, nanobot, ZeroClaw and Aider.
- Added: Five new commands: `scan` finds the tools on your computer, `remove` takes out what was written, `status` checks the gateway, `caps` limits a single tool, and `diag` creates a diagnostic report with private details removed.
- Added: Command completion for four shells.
- Added: The gateway panel shows each tool's connection, successes and errors, with a suggested fix for common errors.
- Added: Remaining quota for Kimi Code plans (CN and Global). Read-only, never used for chats.
- Fixed: CodeBuddy was wrongly refused and can now connect.
- Fixed: Junie kept retrying when it used the OpenAI Responses API.
- Fixed: Some tools sent many requests for a single question over the Responses API.

## [0.6.18] - 2026-12-27

### 中文

**能一条命令接入的工具从 6 个增加到 20 个，长回答不再卡住。**

- 新增：能一条命令写好配置的工具从 6 个增加到 20 个，目录扩大到 58 个。
- 新增：能读取 MiniMax M 套餐（中国区和全球区）的剩余额度。只读，不拿来跑对话。
- 改进：所有正常账号都满时，网关会退一步去用暂时靠后的账号，不再直接回「忙」。
- 修复：中文和表情较多的长回答偶尔卡住不动。
- 修复：回答因为长度上限被截断时，外部工具收到的是报错，不是已有内容。
- 修复：Command Code 套餐取消以后，不再被当成还有额度。

### English

**One-command setup grew from 6 to 20 tools, and long answers no longer stall.**

- Added: One-command setup grew from 6 to 20 tools, in a catalog of 58.
- Added: Remaining quota for MiniMax M plans (CN and Global). Read-only, never used for chats.
- Changed: When every healthy account is full, the gateway falls back to accounts it had set aside for a while instead of answering "busy".
- Fixed: Long answers with many Chinese characters or emoji could stall.
- Fixed: When an answer was cut off by the length limit, external tools got an error instead of the text so far.
- Fixed: A cancelled Command Code plan is no longer treated as having quota.

## [0.6.17] - 2026-12-27

### 中文

**DSH 里内置本机网关，其他编程工具也能用同一批订阅。**

- 新增：DSH 里内置了本机网关。打开以后，Claude Code、Codex、OpenCode 等工具可以用同一批订阅。默认关闭，只有这台电脑能连。
- 新增：网关设置卡：搜索 52 个客户端，签发、轮换和撤销令牌。令牌只显示一次。
- 安全：OpenCode Go 和 Ollama Cloud 给外部工具用之前，要先确认服务商那边已经关掉超额扣费。换密钥、增减账号或重启后，要再确认一次。
- 安全：火山方舟套餐用完后可能转为后付费，不再参与选路。

### English

**A local gateway inside DSH, so other coding tools can share your plans.**

- Added: A local gateway inside DSH. Turn it on to use the same subscriptions from Claude Code, Codex, OpenCode and others. It is off by default and only this computer can reach it.
- Added: A gateway card to search 52 clients and to issue, rotate and revoke tokens. Each token is shown once.
- Security: Before OpenCode Go and Ollama Cloud can serve external tools, you confirm that overage is off at the provider. You confirm again after changing keys, adding or removing accounts, or restarting.
- Security: Volcengine Ark plans can switch to postpaid billing when they run out, so they no longer take part in routing.

## [0.6.16] - 2026-12-27

### 中文

**用命令给其他编程工具生成配置，并检查连没连上。**

- 新增：`smart-flash init` 能给 52 个客户端生成配置，其中 6 个可以直接写入。写之前先预览，旧文件留一份备份。
- 新增：`smart-flash doctor` 检查配置和连接，不发对话，不用额度。
- 新增：网关增加 Gemini 接口。

### English

**Commands that set up other coding tools and check the connection.**

- Added: `smart-flash init` creates configuration for 52 clients and can write 6 of them directly. It previews first and keeps a backup of the old file.
- Added: `smart-flash doctor` checks settings and connections without sending a chat or using quota.
- Added: The gateway gained the Gemini API.

## [0.6.15] - 2026-12-27

### 中文

**支持 NanoGPT 订阅和小米 MiMo，加账号前能先测密钥。**

- 新增：账号旁边多了「测试额度读取」，不发对话就能知道密钥能不能读到余量。
- 新增：支持 NanoGPT 订阅和小米 MiMo 中国区个人版。
- 改进：DSH 0.4 里，面板语言跟着 DSH 走。
- 改进：通义千问、百炼和火山方舟套餐改为手动加入。读不到余量时写「额度未知」，不再猜。

### English

**NanoGPT and Xiaomi MiMo plans, and a way to test a key first.**

- Added: **Test Quota Read** next to each account tells you whether a key can read its quota, without sending a chat.
- Added: Support for NanoGPT subscriptions and Xiaomi MiMo CN Personal.
- Changed: On DSH 0.4, the panel follows the language of DSH.
- Changed: Qwen, Bailian and Volcengine Ark plans must be added by hand. When quota cannot be read, the panel says so instead of guessing.

## [0.6.14] - 2026-12-27

### 中文

**短对话会避开双倍计量的高峰时段，断网恢复后先跑你的对话。**

- 改进：短对话会避开双倍计量的高峰时段。在 Go 变慢一倍的 300 个模拟工作日里，主对话落在双倍时段的比例从 24.9% 降到 17.5%。
- 改进：某条线路刚拒绝过一个请求，不会马上又换回去。
- 修复：断网恢复后，等着的主对话先走，不会被后来的后台任务抢先。
- 修复：数据库忙时关闭 DSH 会卡两秒多，现在不会了。
- 修复：英文界面在窄面板里文字溢出。
- 安全：登录钱包和 API 密钥，选了哪个，重启后仍然只用哪个。
- 安全：刚关掉官方余额就退出 DSH，重启后仍然是关着的。

### English

**Short chats avoid double-rate hours, and your chat goes first after a network drop.**

- Changed: Short chats avoid peak hours that count double. Over 300 simulated workdays with Go at half speed, the share of main-chat replies at the double rate fell from 24.9% to 17.5%.
- Changed: A route that has just refused a request is not tried again right away.
- Fixed: After a network drop, a waiting main chat goes before background tasks that arrived later.
- Fixed: Closing DSH while its database was busy could hang for more than two seconds.
- Fixed: English text overflowed in narrow panels.
- Security: The login wallet or API key you chose stays the only one charged after a restart.
- Security: Turning Official Balance off and quitting DSH right away now keeps it off after a restart.

## [0.6.13] - 2026-12-27

### 中文

**首次公开发布，面板支持中英文切换。**

- 新增：面板支持中英文，点一下就切换，也会跟随 DSH 的语言。
- 新增：能读取 Ollama Cloud 旧版的会话和每周额度。
- 改进：同一档的请求按先来后到处理。
- 改进：某条线路反复没有回应时，后台任务按 1、2、4 分钟拉长重试间隔。在 300 个慢服务商的模拟工作日里，后台任务最长等待从 158.8 分钟降到 102.3 分钟。
- 修复：窄输入框里「官方」标识会被挤掉。
- 修复：冷启动时设置页一直转圈。
- 修复：Command Code 拒绝某一条内容时，不再把整个账号暂停。
- 安全：官方余额锁定你选的扣费来源。登录钱包或 API 密钥失效时，不会改扣另一边。

### English

**First public release, with a panel in English and Chinese.**

- Added: The panel is available in English and Chinese. Switch with one click, or let it follow DSH.
- Added: Reads the older session and weekly quota of Ollama Cloud.
- Changed: Requests of the same priority are handled in the order they arrive.
- Changed: When a route stops responding, background tasks wait 1, 2 and then 4 minutes between retries. Over 300 simulated workdays with a slow provider, the longest background wait fell from 158.8 to 102.3 minutes.
- Fixed: The **Official** badge could be pushed out of a narrow composer.
- Fixed: Settings could keep loading after a cold start.
- Fixed: When Command Code refuses one message, the whole account is no longer paused.
- Security: Official Balance is locked to the source you choose. If the login wallet or API key stops working, the other one is not charged.

## [0.6.12] - 2026-12-27

### 中文

**一家订阅拒绝了请求，会在开始回答前自动换另一家。**

- 新增：某家订阅拒绝了请求，会在开始回答前换另一家再试。官方余额不参与。
- 新增：OpenCode Go 没开 Global 地区时，面板会写明去哪里打开。
- 改进：出错时先说原因。新对话会提示大概由哪个账号来答，以及为什么。

### English

**When one subscription refuses a request, another one answers instead.**

- Added: If one subscription refuses a request, another one is tried before the answer starts. Official Balance is never part of this.
- Added: When an OpenCode Go account is missing the Global region, the panel tells you where to turn it on.
- Changed: Errors state the cause first. New chats show which account is likely to answer and why.

## [0.6.11] - 2026-12-26

### 中文

**支持 DSH 0.4，新对话优先用答得快的账号。**

- 新增：支持 DSH 0.4，可以从 0.3 原地升级，旧会话接着聊。
- 改进：新对话优先用答得快的账号。老对话的线路一直很慢时，会在你发新消息时换走。
- 改进：退出更快，实测 0.3 秒到 0.5 秒。

### English

**DSH 0.4 support, and new chats prefer faster accounts.**

- Added: Support for DSH 0.4, with in-place upgrades from 0.3. Existing chats carry on.
- Changed: New chats prefer accounts that answer quickly. A chat on a persistently slow route moves when you send a new message.
- Changed: Faster exit, measured at 0.3 to 0.5 seconds.

## [0.6.5] - 2026-12-26

### 中文

**干活时可以不让电脑睡着，重启后仍记得哪些账号用完了。**

- 新增：干活时可以不让电脑睡着。
- 新增：费用提醒旁边就有官方余额的开关。
- 改进：重启后仍然记得哪些账号用完了、你设过的并发上限。
- 改进：限流过后，并发逐条恢复，不会一下子放满。

### English

**Keeps the computer awake while working, and remembers used-up accounts after a restart.**

- Added: An option to keep the computer awake while work is running.
- Added: An Official Balance switch right next to cost warnings.
- Changed: Used-up accounts and your concurrency limits are remembered after a restart.
- Changed: After a rate limit, concurrency comes back one request at a time.

## [0.6.0] - 2026-12-23

### 中文

**全新面板、三种分法、每次请求都有记录。**

- 新增：全新的 ⚡ 面板。
- 新增：三种分法：按本月余额平分、按我定的比例、按顺序。
- 新增：每次请求都有记录：谁答的、用了多少、结果如何。
- 新增：账号里的其他模型也能加进菜单，共用同一套选路和排队。

### English

**A new panel, three ways to split work and a record of every request.**

- Added: A new ⚡ panel.
- Added: Three ways to split work: balance by monthly quota, custom ratio and priority order.
- Added: A record of every request: who answered, how much it used and how it ended.
- Added: Other models on your accounts can join the menu and share the same routing and queue.

## [0.4.0] - 2026-12-21

### 中文

**缓存保温、自动压缩前文、更多账号一起用。**

包含到 0.4.70（2026-12-23）为止的更新。

- 新增：同一家服务商可以加多个账号。同一账号的几把密钥共用一个上限。
- 新增：缓存保温：长对话闲着时，自动替你续住缓存。
- 新增：前文太长时自动压缩，三档可选。
- 新增：并发上限跟着真实请求自动调整。
- 新增：能读取 Command Code 和 Synthetic 的额度。

### English

**Cache warming, automatic compaction and more accounts working together.**

Includes updates up to 0.4.70 (2026-12-23).

- Added: Several accounts per provider. Keys that belong to the same account share one limit.
- Added: Cache warming: long chats keep their cache while idle.
- Added: Automatic compaction for long chats, with three levels.
- Added: Concurrency limits that follow your real requests.
- Added: Quota readings for Command Code and Synthetic.

## [0.3.0] - 2026-12-17

### 中文

**四档排队，你正在聊的对话排在最前面。**

包含到 0.3.17（2026-12-21）为止的更新。

- 新增：四档排队，你正在聊的对话排在最前，还会留一个空位给它。
- 新增：可以打开 DeepSeek 官方余额作补充，默认关闭。每次付费前先在本机记一笔。

### English

**A four-level queue that puts the chat you are in first.**

Includes updates up to 0.3.17 (2026-12-21).

- Added: A four-level queue. The chat you are in goes first, and one seat is held for it.
- Added: DeepSeek Official Balance as an optional backup, off by default. Every paid step is recorded on your computer first.

## [0.2.0] - 2026-12-16

### 中文

**把 OpenCode Go 和 Ollama Cloud 合成一个模型。**

包含到 0.2.27（2026-12-17）为止的更新。

- 新增：「Flash 1214 · 智能订阅」：把 OpenCode Go 和 Ollama Cloud 的账号合成一个模型。
- 新增：开始回答之前出错，自动换一条线路。

### English

**OpenCode Go and Ollama Cloud combined into one model.**

Includes updates up to 0.2.27 (2026-12-17).

- Added: **Flash 1214 · Smart Subscription** combines OpenCode Go and Ollama Cloud accounts into one model.
- Added: When something fails before the answer starts, another route is tried automatically.

[Unreleased]: https://github.com/Frogjiangs/dsh-smart-flash/compare/v0.6.13...HEAD
[0.6.13]: https://github.com/Frogjiangs/dsh-smart-flash/releases/tag/v0.6.13
