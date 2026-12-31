# Install, update and uninstall

**English** · [简体中文](./INSTALL.zh-CN.md) · [Back to the home page](../README.md)

From download to first message takes about 3 minutes.

## Before you start

- On Windows, use DSH 0.3 starting with 0.3.0-rc.2 or 0.4 starting with 0.4.0-rc.1. We tested 0.4.0-rc.1 on Apple silicon. Intel Macs and DSH 0.3 on Mac have not been tested. Find the version under **App → About DeepSeek Harness**.
- At least one subscription. OpenCode Go and Ollama Cloud are the easiest. See [supported subscriptions](./PROVIDERS.md) for the rest.
- Note which model you use now. You will need it if you ever want to go back.

## Install inside DSH

1. In DSH, click **Plugins** on the left, then **Add plugin** at the top right.
2. Paste this address into the box and click **Install**. When it says **Installed**, click **Enable now**.

```text
https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.9/dsh-smart-flash-0.9.9.tgz
```

3. Start a new chat. A ⚡ button next to the model menu means it worked. If you do not see it, choose **App → Quit** and open DSH again. Closing the window with × does not quit DSH.

If Git is installed on your computer, `https://github.com/Frogjiangs/dsh-smart-flash` is enough. Without Git, that short address fails with "The plugin could not be installed".

> [!WARNING]
> Normally DSH does not ask about install scripts. If it does, decline and check that the address is the one above.

## Install from the package file

Use this if DSH cannot reach GitHub, or if you want to check the file first.

**Already using Smart Flash?** Read the [update notes](#update) before pasting the new package path, and keep your current `.tgz`. If an interrupted update leaves ⚡ missing or shows a version mismatch, [restore the previous package](./TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update).

Download two files from the [latest release](https://github.com/Frogjiangs/dsh-smart-flash/releases/latest) into the same folder. Do not unpack them:

| File | What it is |
| --- | --- |
| `dsh-smart-flash-<version>.tgz` | The plugin package |
| `SHA256SUMS` | Checksums, to confirm that the package is complete and unchanged |

1. Right-click the `.tgz` file and choose **Copy as path**.
2. In DSH, click **Plugins** on the left, then **Add plugin** at the top right. DSH 0.4 opens a box for text only. It has no file picker and does not mention package files, but pasting the path works. If DSH 0.3 asks how to add it first, choose **Install third-party plugin**.
3. Remove the quotation marks at both ends of the path and click **Install**. After a few seconds it says **Installed**. Click **Enable now**.
4. Start a new chat. If you see ⚡, it worked.

### Verify and install with PowerShell

Use this if the DSH screen does not work for you, or if you want to check the file first. Quit DSH with **App → Quit**. Open PowerShell, change the first line to your file, paste the whole block and press Enter.

```powershell
$Tgz = 'D:\Downloads\dsh-smart-flash-<version>.tgz'
$App = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$Dsh = "$App".Trim('"') + '\resources\runtime\cli\bin\dsh.cmd'
$Want = '^[0-9a-fA-F]{64}  ' + [regex]::Escape((Split-Path -Leaf $Tgz)) + '$'
$Line = Get-Content -LiteralPath (Join-Path (Split-Path -Parent $Tgz) 'SHA256SUMS') -ErrorAction SilentlyContinue |
    Where-Object { $_ -match $Want } | Select-Object -First 1
if (-not (Test-Path -LiteralPath $Dsh)) {
    'DSH was not found. Nothing was installed.'
} elseif (-not $Line -or (Get-FileHash -LiteralPath $Tgz -Algorithm SHA256).Hash -ne $Line.Substring(0, 64)) {
    'The package does not match SHA256SUMS. Nothing was installed.'
} else {
    & $Dsh plugin --profile desktop add $Tgz --offline --ignore-scripts
}
```

It finds your DSH folder, compares the package with the checksums and installs only if both checks pass. It does not go online.

## Add your first account

> [!TIP]
> On a new OpenCode Go account, select `Global` under `Settings › Privacy › Regions` in the OpenCode console before you add it. Flash 1214 does not work without it. If the account is already added, click **Refresh usage** at the top right of the panel afterwards.

1. Open ⚡ → **Add account**. For a compatible DSH account, choose **Saved**, check the account and region, then click **Add to routing** or **Link account**. The key stays in DSH. For a new account, search for the provider under **Presets**. If several plans or regions appear, choose the one you bought. Paste your chat API key and click **Add**. Expand **Settings, pricing and terms** to see the URL, protocol, recommended model, prices and terms.
   - Fourteen providers are listed under **Presets**: OpenCode Go, Ollama Cloud, Command Code, Synthetic, NanoGPT Subscription, Xiaomi MiMo Personal, StepFun Step Plan (CN and Global), Chutes, Venice.ai, MiniMax M Plan, Tencent Cloud Personal, Bailian / Qwen Personal, Baidu Qianfan Personal and ZenMux Builder.
   - Create keys on the provider's site: `opencode.ai/console` for OpenCode Go, `ollama.com/settings/keys` for Ollama Cloud.
2. Confirm the billing terms if prompted. For accounts that support Flash 1214, click **Select** to make **Flash 1214 · Smart Subscription** the default for new chats. If asked to pick a model, use the model menu. Choose MiMo V2.6 for Xiaomi Personal or Flash 1017 for Qianfan Personal if your plan includes it. Pick a supported model for Bailian accounts without 1214.
3. Check the bottom left of the panel. **Official Balance** should say **Off, no charges**.
4. Send a short message, then open ⚡ → **This chat**. Check the actual account and model under **Last reply** and **Recent requests**. A successful usage check alone does not confirm that the key can send chat requests.

If the panel warns that linking will reduce the context window, check whether you still need the original text in a long chat. A smaller window can make DSH compact an existing chat earlier. **Undo link** keeps the original DSH account and key. It cannot restore text already compacted.

### Plans that need confirmation

For the six plans below, open ⚡ → **Manage routes and accounts**. Check the details and tick the box on each account card before use.

- **MiniMax:** turn off automatic credit-pack deduction in MiniMax settings first. Once the plan is used up, MiniMax takes from your paid credit packs by default, and the plugin cannot see whether that is off.
- **Tencent Cloud:** confirm that you have the Personal plan. Enterprise plans can bill for overage, and the address and key look the same.
- **Bailian / Qwen:** confirm that you have the Personal plan. Team plans use the same address. If you bought an add-on pack, it is used after the plan, and there is no switch for that.
- **Baidu Qianfan:** confirm that you have the Personal plan. If you bought an add-on pack, it is used after the plan.
- **ZenMux:** turn off Extra Usage at `zenmux.ai/platform/subscription` first. If it stays on, usage can switch to pay-as-you-go billing once the plan runs out. Even with a management key, Smart Flash cannot check this switch. Use the subscription key for chat and add the optional management key separately on the account card to see usage.
- **StepFun Global** requires an active Global Step Plan. Confirm that add-on packs may be used first if they expire earlier. Smart Flash also checks for a prepaid account before routing. It cannot read remaining plan credits.

You confirm once. It covers DSH chats and other coding tools and is kept after a restart. A new key or provider needs a new confirmation. An account you turned off and on again needs a new confirmation too. Untick it and the account is no longer used, right away.

### Add another account

Under **Manage routes and accounts**, find the provider and add an account. Give it a name you will recognise and paste the key.

- A key from a **different account**: choose the option for a separate account with its own quota.
- A second key from the **same account**: choose the option for another key that shares the quota. Otherwise the quota is counted twice.

Before you use several accounts from one provider, read [its terms](./PROVIDERS.md#several-accounts-from-one-provider). Some do not allow it.

### Plans that are not in the list

Start from a similar preset to bring its URL and model into **Custom**. Check the destination, protocol and model before pasting a key. Changing the provider or address clears the unsaved key.

You can also open **Add account → Custom** and save a name, base URL, protocol, model and key directly to DSH. Automatic routing stays off by default for unlisted endpoints. To link an existing configuration, open ⚡ → **Manage routes and accounts → Other providers in DSH**.

Every saved card under **Settings → Models** has a **Test Quota Read** button. It tells you whether the key can read its quota, without sending a chat.

### If adding an account gets stuck

| You see | What to do |
| --- | --- |
| The key did not pass the check | Paste it again in the same form and click **Retry key**. No duplicate account is created. If you close and reopen **Add account**, it also offers to correct that key or add another account |
| The account was saved but not connected | Reopen **Add account** and check the original account. If DSH has the correct key, click **Retry connect** |
| You changed your mind | For a new account, click **Undo add**. For a saved account, **Undo link** keeps the DSH settings and key |
| Removal was interrupted | Check the account and follow the prompt for **Retry removal** or **Retry delete key**. If another window changed the account, check the current DSH settings first |

## Reading the panel

| You see | Meaning |
| --- | --- |
| Running 1/5 | Up to 5 requests can run at once, and 1 is running. This is not remaining quota |
| First token 0.8s | About 0.8 seconds from sending a request to the first token |
| Per stream 190 tok/s | Each reply writes about 190 tokens per second |
| Cache 98% | 98% of the context came from cache. Higher means less quota used |
| 120M cached tokens this month | Once other tools are connected, open this line. **Used this month, by tool** shows the tokens each one used today and this month. Dollar amounts are estimates, not charges |
| **Official Balance** under **Recent requests** | This request went to DeepSeek. The detail shows whether you selected the balance, all subscription slots were taken, or no subscription was available. Check the bill for actual charges |
| Output limit | Generation reached its limit. The reply may be incomplete. Reported usage still counts |
| Exceeded the context window | Shorten your message or start a new chat and send the material in parts |
| Usage not saved | Expand the warning to check the local state folder. Totals may be incomplete if you restart while the warning is present |
| Refused | The provider did not accept the request. The reason is shown below it |
| Unknown result | Check what the chat and its tools already did before you try again |

**This chat** shows 10 requests, or up to 30 if you ask for more, and is cleared when DSH restarts. Quota used by cache warming is not listed there. See **Background options** for that.

**Used this month, by tool** groups requests by the account settings in effect when they were sent. Saving the same key again can move earlier usage into **unmatched account** without changing the total. Replacing a key in place while DSH is closed can combine usage from two accounts.

### Estimate tokens for a plan allowance

Open **Subscription chat** under **Recent requests**. Two eligible Flash chat requests on the same plan and model let you compare token estimates at peak and off-peak rates.

- **Use this period’s remaining allowance.** For Ollama Cloud, the panel shows the amount, check time and estimated tokens when the reading is at most two minutes old, the period hasn’t reset and at least two requests in this chat match the current account. Shared allowances appear once. The estimate excludes purchased credit and requests from a previous binding. Click **Refresh usage** if the reading expires.
- **Enter a dollar amount.** This works for both OpenCode Go and Ollama Cloud. Go reports percentages, so Smart Flash leaves the dollar amount to you. Enter your plan allowance. Your subscription fee, balance and available allowance can differ.

- Compare the current rate with the other time period. If the next change falls within the published rate schedule, the panel shows it in local time. Select the checkbox to include titles, summaries and other background requests for the same plan and model.
- Calculations run locally. Your amount and selection survive collapsing the section and changing filters. Closing the panel or switching chats resets them.
- Total tokens are input plus output. Input already includes cache reads. Smart Flash adds up the cost of uncached input, cached input and output before working out tokens per dollar of allowance. Missing cache readings count as misses, and the panel tells you how often this occurred. It leaves out records with unreliable counts or missing rates and stops using price data after 90 days.
- For example, take three requests with 500,000 input and 1,000 output tokens each. The first has no cache hits. The next two each read 499,000 tokens from cache. Using the bundled December 15, 2026 rates, US$60 of allowance would cover about **1.13 billion** tokens off-peak or **563 million** at peak. Your mix and the usage limits on your plan affect the result.

## Common settings

All of these are under ⚡ → **Manage routes and accounts → Background options**.

| Setting | Default | What it does |
| --- | --- | --- |
| Auto cache keep-warm | On | Refreshes the cache of idle long chats (every 30 minutes for OpenCode Go, every 4 for others) for up to 3 hours. Uses a little subscription quota, never Official Balance |
| Keep computer awake while working | On | Works only when plugged in and requests are running. Closing the lid or choosing Sleep still works |
| Auto context compaction | Long | Choose **Balanced 512k** to save quota. It compacts at about 460,000 tokens on DSH 0.4 and 380,000 on DSH 0.3 |

## Will it cost money?

- **DeepSeek Official Balance** is off by default. Once on, it has no spending limit, and it turns itself off when the balance runs out. With **Auto**, subscriptions go first. If none can answer, Auto may use an enabled balance, subject to the URL checks below. Selecting **Official** can charge the balance directly.
- **Subscriptions** use your plan quota. Whether going over costs extra is up to the provider, and the plugin cannot see it. If you want plan quota only, turn off overage and auto top-up on the provider's site.
- **DSH's own helper models** for titles, timelines and translation can be set separately on DSH 0.4. If you chose something else under **Settings → Models → Auxiliary model**, check how that model is billed.

The provider's bill is always the final word. For each provider's rules, see [supported subscriptions](./PROVIDERS.md).

## Update

Click **What's new** in the ⚡ panel for release notes. **When moving from 0.9.0–0.9.5 to 0.9.7 or later, click Update once even if auto-update is on.**

- **Check OpenCode Go and Ollama Cloud URLs before updating.** Starting with 0.9.7, two or more trailing slashes or a conflicting model URL pause an enabled subscription. Auto can use other available subscriptions. It blocks fallback to Official Balance as long as any affected line stays enabled. [Fix each URL](./TROUBLESHOOTING.md#accounts) and refresh usage, or turn off the affected lines. Auto then follows your current balance setting. Selecting **Official** yourself can still charge the balance. You can turn off **Official Balance** before updating.
- **If you are upgrading from 0.9.0–0.9.3**, keep the `.tgz` for your current version from [Releases](https://github.com/Frogjiangs/dsh-smart-flash/releases). Those versions cannot check for locked files. Close terminals and editors using the plugin folder.
- **Let current work finish.** Smart Flash waits for chats, external tool requests and other DSH instances to go idle. The ⚡ icon temporarily disappears. If a message was held back, send it again when the update is complete.
- **Keep DSH open.** Starting with 0.9.4, updates through the ⚡ panel verify both packages and save copies under `state/smart-flash-subscriptions/recovery` in your DSH data folder. DSH may contact the previous install source again. Keep the active local package, which DSH still references.
- If the new version fails to start, Smart Flash tries to restore the local copy. After a power loss, a locked file or a version mismatch, [check and repair the installation](./TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update) before changing other plugins.
- **If you run multiple instances of DSH, wait for the update to finish, then quit and reopen all of them.** Each updated instance checks account switches, payment sources and confirmations before sending. An instance still running an older version may keep using its previous settings.
- **Bailian Personal accounts saved with only an API key (or without an explicit base URL) must be confirmed once more after upgrading to 0.9.4** (and again if rolling back to 0.9.3).
- Withdrawing a billing confirmation stops use of the account immediately. If the card says Smart Flash is retrying the save, let it finish. If you roll back during that time and confirm again in the older version, you may need to repeat the confirmation when you upgrade again.
- **Withdrawn versions are not installed.** If the version you were offered has been withdrawn or replaced, it says so and keeps the one you have.

To change how it reminds you, open ⚡ → **Manage routes and accounts**:

| Switch | Default | What it does |
| --- | --- | --- |
| Check daily | On | Tells you about new versions and installs nothing. It looks once a day at which release on GitHub is the latest and sends nothing about you |
| Auto-update when idle | Off | Installs by itself when DSH is idle. Versions with major changes still need your click |

### Move from 0.8.0 or earlier

Version 0.8.0 and earlier is listed under **Plugins** as `@personal/dsh-smart-flash` and gets no updates. You only have to move once. Accounts, settings and chats stay.

1. Wait until your chats and other coding tools have stopped.
2. Under **Plugins**, uninstall `@personal/dsh-smart-flash` and keep its data.
3. Install the new version [as described above](#install-inside-dsh).
4. Start a new chat. When you see ⚡ and your accounts, you are done.

> [!WARNING]
> Never enable the old and the new copy at the same time.

### Go back to an older version

Turn off **Auto-update when idle** and wait for chats to finish. Disconnect VS Code, Nanobot, Zed or OpenClaw before rolling back, then reconnect. Changes made by older versions may leave entries behind, especially if image support was enabled in Zed or OpenClaw while running the older version.

- **0.9.0 and later:** no need to uninstall. Find the version on the [releases page](https://github.com/Frogjiangs/dsh-smart-flash/releases), copy the link of its `.tgz` file and paste it under **Add plugin**, as when you installed. Click **Install**, then **Enable now**.
- **0.8.0 and earlier:** uninstall the current version under **Plugins**, keep its data, then install the old package file. DSH 0.4 needs version 0.6.11 or later.

## Disable or uninstall

1. If you connected other coding tools, click **Disconnect** for each one in the panel first. Otherwise their settings stay behind.
2. Wait for running tasks to finish, then open `dsh-smart-flash` under **Plugins**. The page says which model new chats will use afterwards.
3. Click **Disable** or **Uninstall**. On DSH 0.4, uninstall is in the **…** menu next to the disable button. When ⚡ is gone, you are done.

Afterwards:

- **New chats** go back to the default model you had before, if it was a subscription. When you enable the plugin again, they return to the smart subscription. A model that may charge you, such as DeepSeek's own, is not switched back by itself. Click **Select model** at the bottom right of the message box and pick one.
- **Older chats** that used the smart subscription need the same: click **Select model**, pick one and carry on. A message sent before that shows an error, but nothing in the chat is lost. Once the plugin is enabled again, chats you did not switch work as before.

> [!WARNING]
> On DSH 0.4, helper models such as titles go back to the DSH default after you disable or uninstall the plugin. That may use the balance of the DeepSeek account you are signed in to. If you do not want that, change **Settings → Models → Auxiliary model** first.

### Remove it when DSH does not open

Quit DSH completely. If its window will not open, right-click its icon at the bottom right of the screen and quit there. Then paste this block into PowerShell as it is. It removes only this plugin.

```powershell
$App = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall' -ErrorAction SilentlyContinue |
    ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } |
    Select-Object -First 1 -ExpandProperty InstallLocation
$Dsh = "$App".Trim('"') + '\resources\runtime\cli\bin\dsh.cmd'
if (Test-Path -LiteralPath $Dsh) {
    & $Dsh plugin --profile desktop remove 'dsh-smart-flash' --config.offline=true --config.ignore-scripts=true
} else {
    'DSH was not found. Nothing was changed.'
}
```

Do not delete the whole `.dsh` folder. Your chats and settings are in it.

## Where your data lives

- **Keys** are stored by DSH under **Settings → Models**. Uninstalling the plugin does not remove them.
- **The DSH data directory** defaults to `%USERPROFILE%\.dsh` on Windows and `~/.dsh` on macOS and Linux. If the instance was launched with `DSH_HOME` set, use that directory.
- **Settings and logs** are under `state/smart-flash-subscriptions` in the data directory. Logs hold times, usage and account names, not chats or keys, for up to 14 days and 64 MiB. [Find an update backup](./TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update)
- If you ever changed the cache warming switch, there is also a `smart-flash-v2` folder next to it.

### What stays after uninstalling

Uninstalling removes only the plugin itself. The rest stays, so a reinstall picks up where you left off:

| What stays | To remove it |
| --- | --- |
| Accounts and keys | Under **Settings → Models**, click **Delete** on the card. You can also revoke the key on the provider's site |
| Settings, logs and the list of connected tools | Quit DSH and delete the two folders above |
| Your chats | Not affected. Nothing to do |

If something goes wrong, see [Troubleshooting](./TROUBLESHOOTING.md).
