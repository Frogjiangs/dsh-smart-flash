# 安装、升级和卸载

[English](./INSTALL.md) · **简体中文** · [回到主页](../README.zh-CN.md)

从下载到发出第一条消息，大约 3 分钟。

## 装之前

- Windows 支持 DSH 0.3 系列（从 0.3.0-rc.2 起）和 0.4 系列（从 0.4.0-rc.1 起）。Apple 芯片 Mac 已验证 DSH 0.4.0-rc.1。Intel Mac 和 Mac 版 DSH 0.3 尚未实测。版本号在「应用 → 关于 DeepSeek Harness」里。
- 至少一份包月的编程订阅。OpenCode Go 和 Ollama Cloud 最省事。能用哪些，看[支持的订阅](./PROVIDERS.zh-CN.md)。
- 记下现在用的是哪个模型，以后想退回来要用。

## 在 DSH 里安装

1. 在 DSH 左侧点「插件」，再点右上角「添加插件」。
2. 把下面这行网址贴进输入框，点「安装」。看到「已安装」后，点「立即启用」。

```text
https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.4/dsh-smart-flash-0.9.4.tgz
```

3. 点「新会话」。输入框右下方、模型菜单旁边出现 ⚡，就装好了。没出现的话，点「应用 → 退出」再打开 DSH。只点窗口的 × 不算退出。

电脑上装过 Git 的话，也可以只贴 `https://github.com/Frogjiangs/dsh-smart-flash`。没装 Git 时，这个短网址会报「插件安装失败」。

> [!WARNING]
> 平时不会问你安装脚本的事。如果弹出「需要允许安装脚本」，请不要允许，核对一下网址是不是上面这个。

## 用安装包装

DSH 连不上 GitHub，或者想先核对文件时，用这个办法。

到[最新发布页](https://github.com/Frogjiangs/dsh-smart-flash/releases/latest)下载两个文件，放在同一个文件夹，不要解压：

| 文件 | 是什么 |
| --- | --- |
| `dsh-smart-flash-<版本>.tgz` | 安装包 |
| `SHA256SUMS` | 校验清单，用来确认安装包没有损坏或被改过 |

1. 右键 `.tgz` 文件，选「复制文件地址」。
2. 在 DSH 左侧点「插件」，再点右上角「添加插件」。DSH 0.4 会弹出一个输入框，没有选文件的按钮，提示里也没提压缩包，直接粘贴刚才的路径就行。DSH 0.3 如果先问怎么添加，选「安装第三方插件」。
3. 删掉路径两端的双引号，点「安装」。几秒后看到「已安装」，点「立即启用」。
4. 点「新会话」，看到 ⚡ 就装好了。

### 用 PowerShell 核对并安装

界面里装不上，或者想先核对文件时，用这个办法。先点「应用 → 退出」，完全退出 DSH。然后打开 PowerShell，把第一行换成你的文件路径，整段粘贴，回车。

```powershell
$Tgz = 'D:\下载\dsh-smart-flash-<版本>.tgz'
$App = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$Dsh = "$App".Trim('"') + '\resources\runtime\cli\bin\dsh.cmd'
$Want = '^[0-9a-fA-F]{64}  ' + [regex]::Escape((Split-Path -Leaf $Tgz)) + '$'
$Line = Get-Content -LiteralPath (Join-Path (Split-Path -Parent $Tgz) 'SHA256SUMS') -ErrorAction SilentlyContinue |
    Where-Object { $_ -match $Want } | Select-Object -First 1
if (-not (Test-Path -LiteralPath $Dsh)) {
    '没找到 DSH 的安装文件夹，没有安装。'
} elseif (-not $Line -or (Get-FileHash -LiteralPath $Tgz -Algorithm SHA256).Hash -ne $Line.Substring(0, 64)) {
    '安装包和 SHA256SUMS 对不上，没有安装。'
} else {
    & $Dsh plugin --profile desktop add $Tgz --offline --ignore-scripts
}
```

它会找到 DSH 的安装文件夹，比对安装包和校验清单，两项都通过才安装。全程不联网。

## 加第一个账号

> [!TIP]
> OpenCode Go 的新账号，先在它的控制台 `Settings › Privacy › Regions` 选上 `Global` 再加，不然用不了 Flash 1214。已经加好的，选完点面板右上角的「刷新用量」。

1. 点 ⚡ →「加账号」。如果 DSH 已保存兼容账号，选「已有账号」，核对账号和地区，点「加入选路」或「接入账号」，无需再填密钥。新账号选「推荐配置」，选好套餐和地区，贴上 API 密钥，点「添加」。展开配置说明可查接口地址、协议、推荐模型和价格条款。
   - 「推荐配置」里能直接选的有十四家：OpenCode Go、Ollama Cloud、Command Code、Synthetic、NanoGPT 订阅、小米 MiMo 个人版、阶跃星辰（中国区和国际区）、Chutes、Venice.ai、MiniMax M、腾讯云个人版、百炼 / 千问个人版、百度千帆个人版和 ZenMux Builder。
   - 密钥在服务商网站上创建。OpenCode Go 在 `opencode.ai/console`，Ollama Cloud 在 `ollama.com/settings/keys`。
2. 按提示确认付款条件。支持 Flash 1214 的账号可点「选用」，将「Flash 1214 · 智能订阅」设为新会话默认模型。需要手选时，打开模型菜单，选择套餐支持的型号。例如小米个人版可选 MiMo V2.6。千帆个人版若含 Flash 1017，请手动选用。百炼没有 1214 时也请手选。
3. 看一眼面板左下角，「官方余额」应该写着「没开，不扣费」。
4. 发一条短消息，再点 ⚡，往下滚到「本会话」，就能看到这一步是哪个账号答的。

### 需要逐个确认的套餐

下面六种套餐要先确认才能用。点 ⚡ →「管理线路和账号」，在每个账号的卡片上核对后打勾。

- **MiniMax**：先到 MiniMax 后台关掉积分包自动扣除。套餐用完后，它默认会接着扣你买的积分包，这里查不到关没关。
- **腾讯云**：确认你买的是个人版。企业版能开超额按量付费，从地址和密钥上分不出来。
- **百炼 / 千问**：确认你买的是个人版。团队版用的地址一样，分不出来。买过用量包的话，套餐用完会接着扣它，这一项没有开关。
- **百度千帆**：确认你买的是个人版。买过加油包的话，套餐用完会接着扣它。
- **ZenMux**：先到 `zenmux.ai/platform/subscription` 关掉 Extra Usage。它开着时，套餐用完会改成按量计费。插件即使有管理密钥也看不到这个开关。用订阅密钥对话，想查余量时再在账号卡片上单独添加管理密钥。
- **阶跃星辰国际区**　确认已经开通国际区 Step Plan，并了解先到期的加油包可能先扣。插件还要查到账号是预付费才能启用。它查不到套餐余量。

确认一次就行，DSH 对话和其他编程工具都算数，重启后仍有效。换了密钥或服务商要重新确认。停用后再打开，也要重新确认。取消打勾，马上就不再用它。

### 再加一个账号

在「管理线路和账号」里，找到那一家，点「加账号」。填一个好认的名称，贴上密钥。

- 贴的是**另一个账号**的密钥：选「另一个账号，额度独立」。
- 贴的是**同一个账号**新开的密钥：选「同一账号的另一把密钥，共用额度」，不然额度会算重。

同一家开几个账号之前，先看[那家的条款](./PROVIDERS.zh-CN.md#同一家开多个账号)，有的不允许。

### 列表里没有的订阅

点「加账号」顶上的「自定义」，可以直接填写名称、接口地址、协议、模型和密钥保存到 DSH；这类账号默认不自动加入选路，确认无误后再到 ⚡ →「管理线路和账号」启用。也可以在 DSH「设置 → 模型」里配好后，回到 ⚡ →「管理线路和账号 → DSH 里的其他供应商」加进来。

「设置 → 模型」里每张已保存的卡片上都有「测试额度读取」，点一下就知道密钥能不能读到余量。它不发对话。

### 加到一半卡住了

| 看到 | 怎么办 |
| --- | --- |
| 密钥没通过检查 | 在原来的表单里重贴，点「只重试密钥」，不会多出一个账号。关掉弹窗后再点「加账号」，也会提示更正那把密钥或另加一个账号 |
| 账号存好了，但没接上 | 点「只重试接入」 |
| 不想加了 | 点「撤销这次添加」 |

## 看懂面板

| 看到 | 意思 |
| --- | --- |
| 在跑 1/5 | 最多同时跑 5 条，现在有 1 条。这不是剩余额度 |
| 首字 0.8s | 发出请求到收到第一个字，大约 0.8 秒 |
| 单路 190 tok/s | 每条回答每秒大约写 190 个 token |
| 缓存 98% | 前文里有 98% 从缓存读，越高越省额度 |
| 本月命中缓存 | 接了别的工具以后，点开这一行，「本月谁用了多少」里写着每个工具今天和本月用了多少 token。钱是折算价，不是花费 |
| 黄色「官方余额」 | 这一步用了 DeepSeek 余额，会扣费 |
| 被拒绝 | 服务商没有接，原因写在下面 |
| 结果未知 | 先看看对话和工具做到哪一步，再决定要不要重来 |

「本会话」先显示 10 条，点「再显示」最多看 30 条，重启 DSH 后清空。保温用掉的额度不记在这里，在「后台选项」里看。

## 常用设置

都在 ⚡ →「管理线路和账号 → 后台选项」。

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| 全会话自动缓存保温 | 开 | 长对话闲着时定时续缓存（OpenCode Go 每 30 分钟，其他每 4 分钟），最长 3 小时。会用一点订阅额度，不碰官方余额 |
| 干活时不让电脑睡着 | 开 | 插着电并且有请求在跑时才管用。合盖和手动睡眠不受影响 |
| 自动压缩前文 | 长文 | 想省额度就选「省额 512k」，约 46 万 token 时压缩（DSH 0.3 约 38 万） |

## 花不花钱

- **DeepSeek 官方余额**默认关。打开后没有消费上限，余额用完会自己关掉。选「自动」时先用订阅，订阅都用不了才扣余额。选「官方」就直接扣余额。
- **订阅**走你的套餐额度。用超以后会不会另外扣钱，由服务商决定，插件看不到。只想用包月额度，请到服务商网站关掉超额扣费和自动充值。
- **DSH 自己的辅助模型**（起标题、写时间线、翻译）在 DSH 0.4 里可以单独选。如果你在「设置 → 模型 → 辅助模型」里另选了别的，请看清那个模型怎么收费。

实际扣了多少，以服务商账单为准。各家的规则见[支持的订阅](./PROVIDERS.zh-CN.md)。

## 更新

有新版时，⚡ 面板顶上会写「有新版」。点「看更新了什么」读说明。**从 0.9.0–0.9.3 升级前，请先在[发布页](https://github.com/Frogjiangs/dsh-smart-flash/releases)保留当前版本的 `.tgz`，关闭打开插件目录的终端和编辑器，再点「更新」。** 这些旧版本不能提前识别文件占用，即使打开了自动更新，跨过 0.9.4 也需要点击确认。

- **等当前工作结束。** 对话、外部工具的请求和其他 DSH 窗口都空闲后才会更新。更新时 ⚡ 会暂时消失。收到「这条没有发出去」时，请等更新结束后再发。
- **更新时别关 DSH。** 从 0.9.4 开始，通过 ⚡ 更新会先核对新旧两版安装包，在 DSH 数据目录的 `state/smart-flash-subscriptions/recovery` 下保存本机副本。DSH 可能会再次访问原安装来源。请保留正在使用的本地包，DSH 还会引用它。
- 如果新版启动失败，插件会尝试从本地包退回。遇到断电、文件被占用或提示版本不一致时，请先[核对并恢复安装](./TROUBLESHOOTING.zh-CN.md#更新后插件不见了)，再改其他插件。
- **同时开着多个 DSH 时，等更新完成，再全部退出并重新打开。** 这样每个实例都会在发送前检查最新的账号开关、付款来源和确认状态。仍在运行的旧版本可能继续沿用原来的设置。
- **百炼个人版只填了密钥或未写接口地址的账号，升级到 0.9.4 后需要重新勾选一次确认**（从 0.9.4 退回 0.9.3 时同样需要重新确认）。
- 取消额外计费确认后，账号立即停用。如果卡片提示「设置还没存上」，请等它自动重试。此时退回旧版、在旧版重新确认，之后再升级，可能还要确认一次。
- **撤下的版本不装。** 你看到提示以后，那一版如果被撤下或换掉，它会告诉你，继续用现在的版本。

想改提醒方式，到 ⚡ →「管理线路和账号」：

| 开关 | 默认 | 说明 |
| --- | --- | --- |
| 每天检查更新 | 开 | 只提示，不会自己装。每天到 GitHub 发布页看一次最新是哪一版，不带你的任何信息 |
| 空闲时自动更新 | 关 | 打开后，空下来就自己装。有大变化的版本仍然要你点一下 |

### 从 0.8.0 和更早的版本换过来

0.8.0 和更早的版本，在「插件」里叫 `@personal/dsh-smart-flash`，收不到更新。换一次就好，账号、设置和会话都会留着。

1. 等对话和其他编程工具都停下来。
2. 在「插件」里卸载 `@personal/dsh-smart-flash`，保留它的数据。
3. 按[上面的步骤](#在-dsh-里安装)装新版。
4. 点「新会话」，看到 ⚡ 和原来的账号，就换好了。

> [!WARNING]
> 新旧两份不要同时启用。

### 退回旧版本

先把「空闲时自动更新」关掉，等对话停下来。如果连了 VS Code、Nanobot、Zed 或 OpenClaw，先在新版里点「断开」，退回后再连。跨版本更改过的条目可能留在工具配置里，尤其是在旧版期间启用图片输入的 Zed 和 OpenClaw。

- **0.9.0 和以后的版本**：不用卸载。到[发布页](https://github.com/Frogjiangs/dsh-smart-flash/releases)找到那一版，复制 `.tgz` 的链接，像安装时一样贴进「添加插件」，点「安装」，再点「立即启用」。
- **0.8.0 和更早的版本**：先在「插件」里卸载现在的版本，保留数据，再装旧版的安装包。DSH 0.4 只能用 0.6.11 及以后的版本。

## 停用和卸载

1. 接过其他编程工具的话，先在面板里逐个点「断开」，不然它们的配置会留着。
2. 等任务跑完，在「插件」里点开 `dsh-smart-flash`。那一页写着停用以后新会话会用哪个模型。
3. 点「停用插件」或「卸载」。DSH 0.4 把「卸载」收在「停用插件」旁边的「…」里。⚡ 不见了，就关掉了。

停用和卸载以后：

- **新会话**：原来的默认模型如果是订阅，会自动换回去；重新启用插件，再换回智能订阅。原来用的是 DeepSeek 官方这类可能扣费的模型，就不自动换，要在输入框右下角的「请选择模型」里自己选一次。
- **旧会话**：用过智能订阅的，也点「请选择模型」选一个，就能接着聊。没选就发消息会报错，内容不会丢。重新启用插件后，没换过模型的旧会话直接能用。

> [!WARNING]
> DSH 0.4 停用或卸载后，起标题这类辅助模型会回到 DSH 的默认设置，可能改走你登录的 DeepSeek 账号余额。介意的话，先到「设置 → 模型 → 辅助模型」改好。

### DSH 打不开时怎么移除

完全退出 DSH（窗口打不开，就在屏幕右下角右键它的图标退出），然后在 PowerShell 里整段粘贴，不用改任何地方。它只移除这个插件。

```powershell
$App = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$Dsh = "$App".Trim('"') + '\resources\runtime\cli\bin\dsh.cmd'
if (Test-Path -LiteralPath $Dsh) {
    & $Dsh plugin --profile desktop remove 'dsh-smart-flash' --config.offline=true --config.ignore-scripts=true
} else {
    '没找到 DSH 的安装文件夹，什么都没有改。'
}
```

不要删除整个 `.dsh` 文件夹，你的对话和设置都在里面。

## 数据放在哪

- **密钥**由 DSH 保存，在「设置 → 模型」里管理。卸载插件不会删掉它们。
- **设置和日志**在 `%USERPROFILE%\.dsh\state\smart-flash-subscriptions`。日志记时间、用量和账号名，不记对话和密钥，最多留 14 天、64 MiB。
- 改过保温开关的话，旁边还有一个 `smart-flash-v2` 文件夹。

### 卸载以后留下什么

卸载只拿掉插件本身。下面这些会留着，以后重装能接着用：

| 留下的 | 想清掉 |
| --- | --- |
| 订阅账号和密钥 | 在「设置 → 模型」里，点那张卡片上的「删除」。服务商网站上的密钥也可以一起停掉 |
| 设置、日志和给其他工具的授权记录 | 退出 DSH，删掉上面那两个文件夹 |
| 你的对话 | 不受影响，不用处理 |

遇到问题，看[排障手册](./TROUBLESHOOTING.zh-CN.md)。
