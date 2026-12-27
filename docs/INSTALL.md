# DSH Smart Flash 安装与使用指南

适用版本：**DSH Smart Flash `v0.6.13`**（DeepSeek Harness 插件，包名 `@personal/dsh-smart-flash`）

DSH Smart Flash 在 DeepSeek Harness（DSH）里用订阅额度运行 **Flash 1214**，自动选择账号并记录每条请求的去向。内置三类订阅配置：OpenCode Go、Ollama Cloud 和 Qwen Token Plan（国际版 / 中国版）。Command Code 与 Synthetic 通过自定义主机识别并读取额度。DeepSeek 官方余额另按量计费，默认关闭。

**中英双语界面。** DSH Smart Flash 自动识别语言，点 `EN / 中文` 即可即时切换。账号面板、快捷浮层、输入栏、设置和开发者诊断视图均支持中英文。

[English](../README.md) · [简体中文](../README.zh-CN.md) · [安全与计费说明](../SECURITY.md) · [发布说明](../dist/RELEASE_NOTES.md)

---

## 1. 下载与环境要求

### 1.1 先下载这两个文件

打开本仓库的 **GitHub Releases** 页面，在最新（或你要装的）版本附件里下载：

| 文件 | 是什么 |
|---|---|
| `personal-dsh-smart-flash-0.6.13.tgz` | 插件安装包（`tgz` 是一种压缩包，**不用解压**） |
| `SHA256SUMS` | 校验清单，用来核对安装包有没有下载损坏或被改动 |

把两个文件放在同一目录，保留原文件名。安装前先核对哈希，第 3 节提供自动校验和手动校验两种方法。

> 请用 [`dist/SHA256SUMS`](../dist/SHA256SUMS) 逐字节核验未签名的 `dist/personal-dsh-smart-flash-0.6.13.tgz`。早期构建包内的 README 保留了公开发布前的未签名说明。

### 1.2 环境要求

- Windows 桌面版 DSH **0.3**（`0.3.0-rc.2` 起）或 **0.4**（`0.4.0-rc.1` 起）。其他版本 DSH 会拒绝安装。
- 查看自己的 DSH 版本：点 DSH 左上角「应用 → 关于 DeepSeek Harness」。
- 装之前先**记下现在用的模型**，以后想退回来要用。
- 至少有一个可用的订阅账号（OpenCode Go / Ollama Cloud / Qwen Token Plan / Command Code / Synthetic 之一，见第 4 节）。

---

## 2. 方式一：在 DSH 界面里安装（约 3 分钟）

1. 右键 `personal-dsh-smart-flash-0.6.13.tgz`，选「复制文件地址」（有的 Windows 写的是「复制路径」）。
2. 在 DSH 左侧点「插件」，再点右上角「添加插件」。如果先问你怎么添加，选「安装第三方插件」。粘贴刚才复制的路径，**删掉两端的双引号**，点「安装」。那里的提示没提到 tgz，照样能装。
3. 看到「已安装」和版本 `0.6.13` 后，点「立即启用」。
4. 点「新会话」。输入框右下方、模型菜单旁边多了一个**闪电按钮**，就装好了。没有的话，点左上角「应用 → 退出」，再打开 DSH（只点窗口的 × 不算退出）。

> 如果弹出「需要允许安装脚本」，**请不要允许**。这个插件不带安装脚本，多半是拿错了文件。

---

## 3. PowerShell 校验与安装

在 DSH 界面里装不上，或者想先核对哈希再装时使用。

1. 先点「应用 → 退出」完全退出 DSH。
2. 确认 `SHA256SUMS` 和 `personal-dsh-smart-flash-0.6.13.tgz` 在同一个文件夹。
3. 按 Win 键，输入 `PowerShell`，回车打开。
4. 把下面第一行的路径换成你的 tgz 实际路径，**整段**复制粘贴，回车。

```powershell
$Tgz = 'D:\下载\personal-dsh-smart-flash-0.6.13.tgz'
$App = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$Dsh = "$App".Trim('"') + '\resources\runtime\cli\bin\dsh.cmd'
$Line = Select-String -LiteralPath (Join-Path (Split-Path -Parent $Tgz) 'SHA256SUMS') -Pattern '^([0-9a-fA-F]{64})  personal-dsh-smart-flash-0\.6\.13\.tgz$' -ErrorAction SilentlyContinue
if (-not (Test-Path -LiteralPath $Dsh)) {
    '没找到 DSH 的安装文件夹，没有安装。'
} elseif (-not $Line -or (Get-FileHash -LiteralPath $Tgz -Algorithm SHA256).Hash -ne $Line.Matches[0].Groups[1].Value) {
    'tgz 和 SHA256SUMS 对不上，没有安装。'
} else {
    & $Dsh plugin --profile desktop add $Tgz --offline --ignore-scripts
}
```

这段脚本做三件事：

- 从注册表里找到 DeepSeek Harness 的安装文件夹（找不到会直接告诉你，不会装任何东西）；
- 按 `SHA256SUMS` 的双空格标准格式（`<64 位哈希>  <文件名>`）找到 `personal-dsh-smart-flash-0.6.13.tgz` 那一行，和你手里文件的 SHA-256 比对（对不上会提示「tgz 和 SHA256SUMS 对不上，没有安装」）；
- 两项都通过后，才离线安装这个插件。

装完打开 DSH，看到闪电按钮就装好了。

**想自己手动核对哈希**，可以把路径换成你的 tgz 路径后运行：

```powershell
(Get-FileHash -LiteralPath 'D:\下载\personal-dsh-smart-flash-0.6.13.tgz' -Algorithm SHA256).Hash
```

把输出和 `SHA256SUMS` 里 `personal-dsh-smart-flash-0.6.13.tgz` 前面的 64 位哈希比对（不区分大小写），一致就说明文件完整。

**换新版本时**：下载新版 tgz 和对应的 `SHA256SUMS`，把上面脚本里的 `$Tgz` 路径和两处 `0.6.13`（普通写法与 `0\.6\.13` 正则写法）换成新版文件名里的版本号即可；文件名以该 Release 的 `SHA256SUMS` 为准。

---

## 4. 发第一条消息（添加第一个订阅账号）

1. 点输入框右下角的**闪电按钮**，再点「加账号」。在「提供商」下拉里选 **OpenCode Go** 或 **Ollama Cloud**，贴上 API 密钥，点「添加」。
   - API 密钥是你从服务商网站拿到的一串密码。表单里会写明密钥在哪个页面创建：OpenCode Go 在 `opencode.ai/console`，Ollama Cloud 在 `ollama.com/settings/keys`。
   - 看到「**密钥已通过检查，可以用了**」后，点「完成」。
   - **OpenCode Go 新账号注意**：还必须到 OpenCode 控制台的 `Settings › Privacy › Regions` 选上 `Global` 那一项（加账号窗口里也会提醒，写着「新账号还要到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，才能用 Flash 1214」）。**不选，Flash 1214 就用不了。**
   - 想加的是 Qwen Token Plan、Command Code 或 Synthetic？它们要先把第一个账号配到 DSH 里，见 [第 5 节](#5-添加更多订阅账号)。
2. 点面板上的「**选用**」。它替你在模型菜单里选好「**Flash 1214 · 智能订阅**」，以后的新会话也默认用它。（没看到「选用」按钮时，直接在输入栏右下角的模型菜单里手动选它。）
3. 看面板左下角。「**官方余额**」写着「**没开，不扣费**」，就不会扣 DeepSeek 的钱。然后关掉面板。
4. 发一条不含隐私的短消息。再点闪电按钮，往下滚到「**本会话**」，里面写着这条走了哪个账号。带黄色「官方余额」标签的才会扣余额，没有就是走订阅。

> 面板上如果有一行「官方余额暂未确认 · 只用订阅不用管」，只用订阅的话不用理它。

### 4.1 装完推荐调优：省下最多额度（Recommended Post-Install Tuning: Save Maximum Quota）

接好订阅账号后，完成下面 4 项检查，通常能在长对话里拿到更高的缓存复用率和更低的额度消耗：

| 推荐配置 | 在哪里调（中文 / EN） | 为什么能省额度 / 避坑 |
|---|---|---|
| **开启自动缓存保温**（默认开启） | 闪电面板首页「**缓存保温** / `Cache keep-warm`」，或「管理线路和账号 → 后台选项」里的「**全会话自动缓存保温** / `Auto cache keep-warm (all sessions)`」 | 长对话（`≥ 4k` token）空闲时约每 **4 分钟**发一次 `maxTokens: 1` 的轻触请求，前台最长 **4 小时**（后台和子任务最长 15 分钟），仅走订阅额度（余量 `< 5%` 自动跳过，绝不触碰官方余额，不写入聊天记录），帮助保住前缀缓存 |
| **改选 512k「省额」压缩档位** | 「管理线路和账号 → 后台选项 → 自动压缩前文（`Auto context compaction`）」→ 选「**省额 512k（推荐）** / `Balanced 512k (Recommended)`」 | 默认为「长文（`Long`）」。切到 **Balanced 512k** 后，DSH 0.3 约在 **381k token**（DSH 0.4 约 **461k token**）自动压缩前文，未命中缓存时少重读约一半上下文，长对话显著省额度 |
| **OpenCode Go 新号勾选 `Global`** | OpenCode 控制台 `Settings › Privacy › Regions` → 勾选 **`Global`**，再点闪电面板右上角「刷新用量 / `Refresh usage`」 | 新账号未勾选 `Global` 会无法调用 Flash 1214，开启后才能稳定参与订阅选路和同池共享缓存 |
| **保持「官方余额」关闭** | 闪电面板左下角「**官方余额** / `Official Balance`」保持为「**没开，不扣费** / `Off, no charges`」 | 除非你明确希望在订阅全满或用尽时由 DeepSeek 按量兜底，否则不要打开；同时请到各订阅服务商网站关闭超额扣款与自动充值（详见 [安全与计费说明](../SECURITY.md)） |

---

## 5. 添加更多订阅账号

### 5.1 内置订阅配置与自定义主机

| 订阅 | 怎么加第一个 | 要注意什么 |
|---|---|---|
| **OpenCode Go** | 点闪电按钮 →「加账号」→ 提供商选 `OpenCode Go`，贴密钥 →「添加」 | 密钥在 `opencode.ai/console` 创建；**新账号必须到控制台 `Settings › Privacy › Regions` 选上 `Global`**，不选 Flash 1214 用不了 |
| **Ollama Cloud** | 同上，提供商选 `Ollama Cloud` | 密钥在 `ollama.com/settings/keys` 创建 |
| **Qwen Token Plan** | 先在 DSH「设置 → 模型」里配好第一个该服务的账号（地址、密钥、模型名按服务商和 DSH 表单提示填，模型须为 Flash 1214），再打开闪电面板 →「管理线路和账号」→ 在「**DSH 里的其他供应商**」里找到它，点「**加入选路**」 | 按密钥所属站点选 `Qwen Token Plan` 或国内版 `Qwen Token Plan CN`；选错站点密钥检查会不过，回原表单重选重贴即可 |
| **Command Code** | 先在 DSH「设置 → 模型」配好第一个，再到「管理线路和账号 → DSH 里的其他供应商」点「**加入选路**」 | 没先在 DSH 配好并加入选路，直接加会提示失败 |
| **Synthetic** | 同 Command Code：先配好第一个 →「DSH 里的其他供应商」→「加入选路」 | 同上 |

> 小提示：「DSH 里的其他供应商」里有一行字——「订阅线路默认不启用。加入前请确认超额后是否会扣费。」加入前请先到服务商网站确认你的套餐不会自动超额扣款。

### 5.2 同一家再加一个账号

1. 点闪电按钮，进「**管理线路和账号**」，在要加的那一家后面点「**＋ 加账号**」。
2. 填「名称」（用来在请求记录里区分账号，比如「主号」「备用」），贴上 API 密钥。
3. 弹窗里「让 Smart Flash 也使用这个账号」默认已勾上；额度选项默认是「**另一个账号，额度独立**」。如果贴的是**同一个账号**新开的另一把密钥，改选「**同一账号的另一把密钥，共用额度**」。
4. 点「添加」。同样看到「密钥已通过检查，可以用了」就点「完成」。

**加账号时卡住了怎么办？**

- **密钥没通过检查**：在原来的表单里重贴一次，点「**只重试密钥**」，不会多出一个账号。
- **账号已保存，但没接上选路**：点「**只重试接入**」（先确认 DSH 里这个账号已加入选路且是开着的）。
- **不想加了**：点「**撤销这次添加**」。

---

## 6. 看懂面板：并发、速度与缓存命中

### 6.1 并发数字怎么读

- 「**在跑 1/5**」：同时最多能跑 5 条请求，现在有 1 条正在等服务商回答。其他会话和派出的任务也计入。
- 账号下面的「**在跑 0/2**」是同一个意思，只算这个账号，**不是剩余额度**。
- 点「**调上限**」改总上限；点账号名改这个账号的上限。同一个账号的几把密钥共用上限。改小后，已经发出的请求会继续跑完。
- 自动并发按真实负载逐级增减。并发 ≥ 2 时，新一轮限流或连续 3 次严重退化可使上限减 1，最低为 1，两次降档至少间隔 120 秒。满载、健康完成数达到 `max(4, 2 × 当前上限)` 且等待期满后，上限加 1，最多恢复到配置值。恢复等待从 5 分钟开始，反复回落时翻倍，最长 60 分钟。

### 6.2 速度与缓存

- 「**首字 0.8s**」：从发出请求到收到第一个字大约等了 0.8 秒。
- 「**单路 190 tok/s**」：近期一条回复每秒大约写 190 个 token（token 是模型计字数的单位），越大越快。几条同时跑时，各条速度可能不同。
- 「**缓存 98%**」：重读前文时，大约有 98% 不用重新算。**越高越省额度。**

---

## 7. 看懂请求记录与常见疑问

### 7.1 请求记录

点闪电按钮，往下滚，看「**本会话**」和「**最近的请求**」。一行是一次请求，写着时间、账号、结果和用量。先显示 10 条，点「再显示 … 条」最多看到 30 条。重启 DSH 后列表清空。

| 看到 | 意思 |
|---|---|
| 在跑 | 还在等回答，暂时没有用量是正常的 |
| 黄色「官方余额」 | 这一笔用了 DeepSeek 余额，会扣费 |
| 未发出 | 没有发给服务商 |
| 被拒绝 | 服务商没有接，原因写在下面。写「限流中」是请求太频繁，不是额度用完 |
| 结果未知 | 先检查对话和工具执行结果，再决定是否继续，以免重复操作 |
| 标题、摘要等 | DSH 写标题或压缩前文时发的请求 |

补充说明：「输入」已包含从缓存里读取的部分；「没收到用量」表示服务商没有给出读数；**缓存保温的用量不记在这里**。

### 7.2 常见疑问

**账号旁写着「密钥无效」怎么办？**
点它旁边的「去模型设置」，找到这个账号，点「编辑」，换上新的密钥保存。一般会自己恢复；没恢复，就点面板右上角的刷新图标。

**账号旁写着「没权限，已暂停」怎么办？**
新开的 OpenCode Go 账号常见原因是还没放行地区：到 OpenCode 控制台的 `Settings › Privacy › Regions` 选上 `Global`，或者确认账号已开通订阅；处理完点面板右上角的「**刷新用量**」即可恢复。

**怎么换账号了？**
平时优先沿用原账号。OpenCode Go 原账号满载时，可直接分流到同路由的空闲账号。启用自动均衡后，线路速度、余量和峰时计量也会影响选择。换账号可能需要重新读取前文。

**答到一半断了怎么办？**
先查看上一步的输出和工具执行结果。有效输出提交后，当前流内不再静默换线。如果断流被标记为 `BROKEN`，DSH 可重试最多 2 次。仍需手动继续时，有「待继续的目标」就点右侧的 ▶ 恢复目标，普通对话点输入框右下角的 ▶ 继续生成。

**发出去的消息一直在排队？**
账号都满着或在限流时，它会排到轮到为止，最多 6 小时，随时能停。等不来的会当场告诉你：账号都要你去处理、额度 6 小时内回不来，或者断网了。

**没换，怎么一会儿「在跑」一会儿「可用」？**
模型在读文件或跑命令时，没有向服务商发请求，账号就空着。下一次请求仍优先用它。

**派出的任务用了哪些账号？**
看主会话的面板，线路按钮下面会写「3 个任务：1 个在「主号」，1 个在「Ollama 2」，1 个在排队。换线路时一起换。」你在主会话改选线路，本会话和它派出的任务从下一次请求起一起换。同一家里用哪个账号，由每个任务各自挑。用 T3 给 DSH 派任务的，它派来的任务正在干活时也算在这一行里。

---

## 8. 计费安全：会不会花钱

- **DeepSeek 余额**　「**官方余额** / `Official Balance`」**默认关**，不打开就不会扣。它点一下就生效，不会再问你，也没有消费上限；没打开成功，旁边会写原因；余额用完，它会自己关掉。打开后，预计下一条会扣费时输入栏会亮出「**官方** / `Official`」，具体扣费取决于你选的线路：
  - 「自动」（`Auto`）：先用订阅，订阅忙不过来或不能用时才扣余额；
  - 「官方」（`Official`）：直接扣余额；
  - 「Go」和「Ollama」等订阅线路：不扣余额。
  普通 DSH 子任务可能跟随主会话使用官方余额。T3 任务及其子任务、缓存保温、DSH Smart Flash 辅助请求和插件提供的其他模型只走订阅。
- **订阅**　走你的套餐额度。后台的「全会话自动缓存保温 / `Auto cache keep-warm (all sessions)`」默认开着，也会用一点。超出后会不会另外扣款，由服务商控制，插件看不到。**请到服务商网站关掉超额扣款和自动充值。**
- **DSH 辅助模型**　DSH 0.4 的标题、时间线和翻译由辅助模型处理。通过智能订阅发送的辅助请求只走订阅。若在「设置 → 模型 → 辅助模型」另选模型，请核对该模型的计费设置。
- 实际扣了多少，以服务商账单为准。更多底层门禁与隔离细则见 [安全与计费说明](../SECURITY.md)。

---

## 9. 后台选项：缓存保温、防休眠与自动压缩档位

点闪电按钮，进「**管理线路和账号 → 后台选项**（`Manage routes & accounts → Background options`）」。前两项**默认都开着**，可以分别关闭。加过账号后，首页也能直接开关「缓存保温 / `Cache keep-warm`」。

| 开关 | 会做什么 | 用不用额度 |
|---|---|---|
| 全会话自动缓存保温（`Auto cache keep-warm (all sessions)`） | 长对话（`≥ 4k` token）空闲后，约每 4 分钟发一次极短的 `maxTokens: 1` 请求，提高下次继续对话时复用前文缓存的机会。前台最长 4 小时，后台和子任务最长 15 分钟，余量低于 5% 时自动跳过。不会往聊天记录里写入消息 | 每次都可能消耗订阅额度，**不用官方余额** |
| 干活时不让电脑睡着（`Keep computer awake while working`） | 插着电并且有请求在跑或排队时，不让电脑自动睡眠。合盖、手动睡眠和关屏幕不受影响 | 不用 |

- 关掉保温，就不再发新的保温请求。如果提示设置没存上，点「**重试保存**」；存上之前重启 DSH，保温可能重新开启。
- **自动压缩前文（`Auto context compaction`）**：同一页可调，默认是「**长文** / `Long`」。想省额度，推荐改成「**省额 512k（推荐）** / `Balanced 512k (Recommended)`」或「**超省额 256k** / `Compact 256k`」：
  - 「长文 / `Long`」：按当前线路最小上下文窗口申报，适合一次读很多文件；没用上缓存时，重读更慢。
  - 「省额 / `Balanced 512k`」（推荐）：DSH 0.3 约在 **381k token**（DSH 0.4 约 **461k token**）自动压缩，没用上缓存时少重读约一半前文，长对话更省额度。
  - 「超省额 / `Compact 256k`」：更早压缩，适合额度紧张或频繁换线。
  面板上会写明各档位对应「聊到约多少万 token 时自动压缩前文」；如果当前线路窗口较小，选「长文」和「省额」可能一样。
- 插件还会向服务商查余量，**查余量时不会带上你的对话**。

---

## 10. 卸载、停用与换版

### 10.1 正常卸载（先换模型，再卸载）

要按顺序来：**先换模型再卸载**。用过智能订阅的旧会话不会自己换回来，漏掉的，发消息会报错。

1. 等任务跑完，点「**新会话**」，在模型菜单里选回原来的模型。以后的新会话也会跟着改回来。
2. 用过智能订阅的**旧会话**，逐个选回原来的模型。
3. 在 DSH 左侧点「插件」，在「已安装插件」里找到 `@personal/dsh-smart-flash`。点它的名称，再点「卸载」并确认。
   - DSH 0.4 起：它在左边那一列的「已安装」里，「卸载」收在「停用插件」旁边的「…」里。
4. 点「应用 → 退出」，再打开 DSH。闪电按钮不见了，就退干净了。

### 10.2 只想停一阵 / 换版本

- **只想停一阵**：做完上面第 1、2 步，关掉它右边的开关就行（DSH 0.4 起点「停用插件」）。
- **换版本**：先按 10.1 卸载，再装另一个版本的 tgz（在 DSH 0.4 上只能换到 `0.6.11` 及以后的版本）。命令行换版见 [第 3 节](#3-powershell-校验与安装) 末尾的说明。
- **DSH 0.4 特别提醒**：在 DSH 0.4 上卸载或停用后，起标题、写时间线等辅助模型会回到 DSH 默认设置，**可能改走已登录的 DeepSeek 账号余额**，请先到「设置 → 模型 → 辅助模型」改好。

### 10.3 界面打不开时怎么移除

1. 完全退出 DSH。窗口还在，就点「应用 → 退出」。窗口打不开，就在屏幕右下角的托盘里右键 DSH 图标，选「退出 DeepSeek Harness」。
2. 按 Win 键，输入 `PowerShell`，回车打开。整段粘贴，回车，**不用改任何地方**。它只移除这个插件。

```powershell
$App = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$Dsh = "$App".Trim('"') + '\resources\runtime\cli\bin\dsh.cmd'
if (Test-Path -LiteralPath $Dsh) {
    & $Dsh plugin --profile desktop remove '@personal/dsh-smart-flash' --config.offline=true --config.ignore-scripts=true
} else {
    '没找到 DSH 的安装文件夹，什么都没有改。'
}
```

3. 打开 DSH，闪电按钮应该不见了。新会话会显示「请选择模型」，选回原来的模型。用过智能订阅的旧会话也要逐个换回。

如果提示没找到安装文件夹：右键桌面上的 DSH 快捷方式，选「属性」，「目标」里 `DeepSeek Harness.exe` 所在的文件夹就是安装文件夹。把下面命令里的「安装文件夹」换成它的完整路径，其余不动，再运行：

```powershell
& '安装文件夹\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop remove '@personal/dsh-smart-flash' --config.offline=true --config.ignore-scripts=true
```

> **不要删除整个 `.dsh` 文件夹**，你的对话和设置都在里面。

---

## 11. 数据留在哪

- **密钥**　由 DSH 保存，在「设置 → 模型」里管理。卸载插件不会删掉它们。
- **消息**　发给当时选中的服务商。
- **插件自己的设置和运行日志**　在 `%USERPROFILE%\.dsh\state\smart-flash-subscriptions`，把它贴进文件资源管理器的地址栏就能打开。日志记时间、用量、请求用途和账号名，不记对话和密钥，最多留 14 天、64 MiB。改过保温开关的用户还会有相邻的 `smart-flash-v2` 文件夹。卸载后两处都保留，方便重装；要清除这些设置，先退出 DSH，只删除这两个插件目录。

反馈问题时，**不要附上日志、密钥或带隐私的截图**。

---

## 12. 搭配 Harness Bridge 使用

- 只想在 DSH 里用订阅额度跑 Flash 1214：装好本插件就够了，不需要安装任何其他组件。
- 若要从 T3 通过本机 MCP 派发 DSH 任务，请按独立仓库 `harness-bridge` 的说明安装、配对。DSH Smart Flash 的安装包只包含 `@personal/dsh-smart-flash`。
- 两者互不依赖，可以同时安装；Harness Bridge 不会改动 DSH Smart Flash 的线路和计费开关。

---

## 13. 来源和许可

- 本项目在 [@liyuk/dsh-quota-router 2.0.1](https://github.com/Liyuk/dsh-quota-router/tree/387ebe64c140e273e731c68c4b965a82b53c62ef) 的基础上修改，沿用它的 MIT 许可，全文见 [LICENSE](../LICENSE)。
- 发行包未签名，请从本仓库 GitHub Releases 下载，并核对 `SHA256SUMS`。
