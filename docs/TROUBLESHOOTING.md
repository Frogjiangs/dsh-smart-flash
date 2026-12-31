# Troubleshooting

**English** · [简体中文](./TROUBLESHOOTING.zh-CN.md) · [Back to the home page](../README.md)

Find what you see below. Messages in the panel usually name the cause already, so read those first.

## Install and start

| You see | What to do |
| --- | --- |
| "The plugin could not be installed" | Check that the whole address was pasted. It ends in `.tgz`. If it did, DSH probably cannot reach GitHub. Download the package in your browser and [install from the file](./INSTALL.md#install-from-the-package-file) |
| DSH refuses to install it | Your DSH is too old. You need 0.3 from `0.3.0-rc.2` or 0.4 from `0.4.0-rc.1` |
| A request to allow install scripts | Decline. You probably have the wrong plugin. Compare the address with the one in the [install guide](./INSTALL.md#install-inside-dsh) |
| Installed, but no ⚡ | Choose **App → Quit** and open DSH again. Closing the window is not enough |
| "The package does not match SHA256SUMS" | Both files must be from the same version and in the same folder. If they are, download them again |
| DSH no longer opens | [Remove only this plugin](./INSTALL.md#remove-it-when-dsh-does-not-open). Your chats and settings stay |
| ⚡ and Flash 1214 are gone after an update | [Install it again](#the-plugin-is-gone-after-an-update). Your accounts and settings are kept |
| A chat says “Select model” or `no adapter registered` | If you just updated Smart Flash, [check the installation](#the-plugin-is-gone-after-an-update). If you disabled or removed it yourself, click **Select model** at the bottom right of the message box and pick another model |
| ⚡ is gone after you updated DSH, and the chat asks you to select a model | Your DSH is probably newer than the plugin supports, so it was turned off. Open **Plugins** and choose `dsh-smart-flash`. If it says it is not compatible with this DSH version, paste the address of the latest version once more as in the [install guide](./INSTALL.md#install-inside-dsh). Your accounts and settings are kept |

### The plugin is gone after an update

If an update stops halfway, DSH may record a new version before it replaces the old files. Changing another plugin may finish that update even with auto-updates off. Finish active chats and tool requests. Leave other plugins alone until you repair Smart Flash.

**If ⚡ still opens**, check the version and file shown next to **Repair with**. Click it to restore the installation record from the verified local package. Your update settings stay the same. Keep DSH open. If a window is busy or a file is in use, click again once it’s free. A failed click does not queue a repair.

**If the button or plugin is missing**, follow these steps.

1. Close terminals and editors using the plugin folder. Choose **App → Quit**, then reopen DSH. If ⚡ returns, the version is correct and there is no installation warning, you can continue.
2. Find the `.tgz` for the last working version. Starting with 0.9.4, panel updates keep both packages in a subfolder of the recovery directory.

   - **Windows default.** Paste `%USERPROFILE%\.dsh\state\smart-flash-subscriptions\recovery` into the File Explorer address bar.
   - **macOS and Linux default.** Open `~/.dsh/state/smart-flash-subscriptions/recovery`. The `~` is your home folder. Show hidden files if you cannot see `.dsh`.
   - **Custom data directory.** Check the `DSH_HOME` set when the affected DSH instance was launched, for example in its launcher script. Your desktop instance and current terminal may use different settings. Open `state/smart-flash-subscriptions/recovery` inside that directory.

   Starting with 0.9.5, the updater also tries to leave a `RESTORE-<previous version>.txt` file beside the packages. It names the original file. For example, if an update from 0.9.4 stopped halfway, use `dsh-smart-flash-0.9.4.tgz`. That version does not have the repair button. If there is no local backup, download the previous package from [Releases](https://github.com/Frogjiangs/dsh-smart-flash/releases).
3. If DSH still lists the failed version under **Plugins**, uninstall it and **keep the data**. [Install from the package file](./INSTALL.md#install-from-the-package-file) using its full path, then enable it. Leave the file in place.
4. Quit and reopen DSH. Start a new chat and check ⚡, the version, your accounts and payment switches.

### Other messages during an update

| You see | Meaning |
| --- | --- |
| ⚡ temporarily disappears | Wait for the update to finish |
| Waiting for idle | A chat or an external tool is still running, or another DSH window is busy. It starts when they stop |
| Your message was not sent | Installation is in progress. Try again when it finishes |
| Restart DSH to finish | It is installed. Choose **App → Quit** and open DSH again |
| Update failed | Check your connection and free space. If the plugin is missing, use the steps above |
| The plugin folder cannot be replaced | Close terminals and editors using it, check write access and try again |
| The package or backup could not be verified | The plugin was left in place. Check connectivity, free space and file permissions. Keep the previous package |
| A recovery package with the same name differs from the release | Download the matching package from the linked release. Quit all instances of DSH. Save the existing file separately and put the download at the exact path shown. Reopen DSH and retry |
| The installed version and the DSH record disagree | Choose **Repair with** if offered, or reinstall the original package using the steps above. Repair this plugin before changing others |
| Update failed. Previous version restored. | The new version could not start on your computer, so the old one was put back. You can keep working. The same version is not installed again by itself |
| That version was withdrawn or replaced. Nothing was installed. | It changed after you were offered it. Keep using the version you have |
| No update notices at all | Look at ⚡ → **Manage routes and accounts** and check that **Check daily** is on. Nothing is shown when GitHub is out of reach. Version 0.8.0 and earlier [has to move to the new one first](./INSTALL.md#move-from-080-or-earlier) |

## Accounts

**Invalid key**<br />
Click **Model settings** next to it and enter a new key. It usually recovers by itself. If not, click refresh at the top right of the panel.

**Chat was refused but Refresh usage works**<br />
The provider can allow usage checks while refusing chat requests. Check the plan, key permissions and region. Turn off **Official Balance** first if you want to avoid using it. The warning clears after a successful subscription chat on that account. A generated title or a successful usage check alone won’t clear it.

**No usage data yet after saving a key**<br />
Saving a key clears the old quota and reset time. If the plan had run out, click **Refresh usage** to get a new reading. The account stays on hold until then. Auto can still use an enabled **Official Balance**.

**Go or Ollama is paused because the URL does not match**<br />
Two or more trailing slashes or a conflicting model URL pause the affected subscription. Auto can use other available subscriptions. It blocks fallback to Official Balance while the affected line is still enabled. Selecting **Official** yourself can still charge the balance. You can turn off **Official Balance** at the bottom left of the ⚡ panel before making changes. In DSH **Settings → Models**, check the provider and plan against the [endpoint list](./PROVIDERS.md#reference-endpoints-and-key-formats).

- If the URL ends in two or more slashes, leave one. Use lowercase `https` and host name. Omit the default port `:443`. Keep the region and API path.
- If a model has a conflicting URL, back up the DSH configuration first. Remove an extra `baseURL` from that model only if it should use the provider URL. This field may appear only in a hand-edited configuration.

Save the corrected URL and click **Refresh usage**, or turn off the affected line in **Manage routes and accounts**. Once you fix or turn off every affected line, Auto follows your current balance setting. To verify a repair, leave Official Balance off, send a short message, and check **Recent requests** for the original subscription.

External coding tools receive HTTP `503` immediately if the URL mismatch leaves the gateway with no available subscription, and if the account still shows as pending after the fix, click **Overage is off, allow it** for that account in [**Connect other coding tools**](./CLIENTS.md) before sending a new request.

**Configuration mismatch**<br />
Check the URL, API and key settings under **Settings → Models** in DSH. If you changed regions, unlink the old entry in **Manage routes and accounts**, then reconnect it under **Add account → Saved**. Review the payment terms for the new region.

**Unsupported key format, management key, or stray spaces/newlines**<br />
Check that you pasted the chat API key for that plan (not a management key or another provider's key) with no extra spaces or line breaks. If a key was refused earlier, reopening **Add account** lets you correct that key directly without creating a duplicate account.

**Could not read DSH's built-in model catalog; this account is paused**<br />
For key-only Bailian Personal or Xiaomi MiMo accounts, Smart Flash pauses the account safely and sends no requests if DSH's built-in model catalog cannot be read. Update Smart Flash, or fill in the full base URL and model list under **Settings → Models**.

**Access denied, paused**<br />
For new OpenCode Go accounts, the region is usually missing. Select `Global` under `Settings › Privacy › Regions` in its console, then click **Refresh usage**. The subscription may also be inactive or expired.

**Unknown quota**<br />
Some plans have no way to read quota, or the last reading failed. In DSH under **Settings → Models**, click **Test Quota Read** on that provider's card to see why.

**It says used up, but the plan has quota left**<br />
Most plans have several limits: 5 hours, weekly and monthly. Reaching any of them means waiting. The panel shows roughly when it comes back.

**An account cannot be added, or is never used**<br />
Its API does not show whether extra charges are off, so it stays unused. See [supported subscriptions](./PROVIDERS.md).

**An account says "Not confirmed"**<br />
MiniMax, Tencent Cloud, Bailian, Baidu Qianfan, ZenMux and StepFun Global are used only after you confirm them. Open ⚡ → **Manage routes and accounts** and tick the box on the account's card. A new key needs a new confirmation, and so does an account you turned off and on again. [What you confirm](./INSTALL.md#plans-that-need-confirmation)

**Route settings require a newer version of Smart Flash**<br />
Keep your settings, switch back to the version that saved them and restart DSH. This version cannot rebuild a newer route database.

**Cannot read route settings**<br />
Open ⚡ → **Manage routes and accounts**. If **Restore defaults** appears at the top, you can use it to reset the routes. Smart Flash saves a separate copy of your old settings and leaves keys intact.

**Sharing settings could not be read, so defaults are used**<br />
Only the small file with your ratios or limits is damaged, and chats keep working. The damaged file stays where it was, with `.unreadable-` and the time added to its name. Choose how to split work once more and you are done.

**Smart Flash cannot read the links for custom subscriptions**<br />
Check file permissions, quit DSH and reopen it. If the warning remains, open the ⚡ home panel. If you see a notice about removed accounts, expand it and click **Clean up**. Click **Unlink** for every account with this warning. Check each URL in **Settings → Models**, then click **Add to routing** for the accounts you recognize. Unlinking keeps your DSH accounts and keys.

**Official Balance is on but the payment source is unavailable**<br />
Check file permissions and restart DSH. If the saved approval is missing or damaged, turn off **Official Balance**. Check the payment source and turn it back on only if you want to use that balance. If you run multiple DSH instances, quit and restart all of them after updating so they share the billing lock.

**The local payment record is busy**<br />
Smart Flash checks again after a short wait. You can stop generation while it waits. If the message persists, check the other windows for a reply before retrying. Leave the payment files in place.

**Cannot read the local payment record**<br />
Smart Flash pauses Official Balance and can still use an available subscription. Quit all instances of DSH. Keep both `paid-steps.jsonl` and `paid-steps.jsonl.lock` in the state directory. In 0.9.15 the lock file also helps verify payment records. Never delete it as a stale lock.

Check read and write access to the state directory. If DSH quit during a write, leave `paid-steps.jsonl.lock-journal` and related files in place. On the next payment check after restart, Smart Flash tries to recover the interrupted write. Avoid resending a message as a test.

After moving data, locate the latest complete set of originals. Check the backup time against the provider’s bill before restoring anything. Make sure no payments occurred after the backup. Keep the journal and its lock file from the same snapshot together. If both main files are lost, restarting cannot identify earlier paid steps.

If you went back to 0.9.9, a cancellation followed by log compaction can leave only the active payments. On upgrading again, Smart Flash cannot tell a cancelled entry from a lost payment. Switching versions cannot bring back discarded entries. Keep Official Balance off and use an available subscription until you can verify the complete record against the provider’s bill.

**Usage not saved**<br />
Expand the warning and check write access to `state/smart-flash-subscriptions` in the DSH data folder. If another item occupies `savings.v1.json.lock`, keep it and check what created it. Smart Flash retries the save. Totals may be incomplete after a restart. There is no need to resend a message to fix the counters.

## Chats

**Stuck in the queue**<br />
Requests wait while every account is full or rate limited, for up to 6 hours. You can stop at any time. Adding an account or stopping background tasks speeds things up.

**An earlier provider rejected this request**<br />
Open ⚡ → **This chat** and check the status and advice for the last attempt on that request. Check what already ran before retrying.

**Only one token came back or the reply says “Output limit”**<br />
Check ⚡ → **Recent requests**. Generation stopped at the output limit and reported usage still counts. Check what the chat and its tools already completed, then shorten the material or start a new chat and send it in parts. A normal one-token reply does not trigger the warning. If the composer warns of dropped messages, take care of the original text first.

**Exceeded the context window**<br />
The provider reported that the request was too long. Keep a copy of the original material. In **Auto**, your next long message on the same model may use a free slot on a subscription with a larger window. If none is available, split the material. A change of account cannot restore text lost during compaction.

**The answer stopped halfway**<br />
Check what its tools already did before you try again. ▶ at the bottom right of the composer continues the answer. A started answer never moves to another account, so nothing is done twice.

**It moved to another account**<br />
The original one was probably full, used up or slow for a while. **This chat** shows who answered each step and how much came from cache.

**Cache suddenly at 0%**<br />
Usually the chat moved to another provider or sat idle for a long time. The cache also starts over when the context itself changes, for example after compaction or a change to system settings or tools.

**The composer shows "Official"**<br />
The badge can refer to the last reply, the active request or a preview of the next route. Check **This chat**. A recent request that used the balance can show why. To avoid using it, turn off **Official Balance** at the bottom left of the panel.

**The composer warns that earlier messages will be (or were) dropped on DSH 0.4**<br />
If a long chat does not fit in the DSH 0.4 summary request, DSH can drop entire earlier messages. The original text stays in the local chat log. Turn off **Official Balance** first if it is on. Temporarily disable all smaller-window accounts listed in the warning. Set compaction to **Long** if prompted. Simply choosing a larger account may still leave the smaller compaction window in effect. If text was already dropped, adjust the window first, then branch from that turn or resend the material you need in parts. Restore your settings when the chat is done.

**An account says its context window is below 128,000 tokens**<br />
DSH Smart Subscription requires at least a 128,000-token context window, so smaller accounts are excluded from DSH routing. External coding tools are unaffected and follow their own model limits.

## Another coding tool cannot connect

If **Test connection** reports a mismatch, check the file first. An older version may have updated it, or someone may have edited it. Once the panel confirms that access was revoked, the tool can no longer use the old token. Existing settings and entries of uncertain ownership stay in place. Check the file and entry named in the panel and remove only what you no longer need.


Click **Test connection** in the panel first. It tells you which step is not ready. On Windows, run the start command in a new PowerShell window.

| You see | Cause and fix |
| --- | --- |
| Connection refused, or it worked yesterday but not today | Check that DSH is open and **Connect other coding tools** is on. A gateway you turned off stays off. If another DSH is using the port, turn off its gateway first. A system reservation can also block the port. Keep your tool connections and retry when the port is available |
| `401` | The token is wrong or was revoked. Try a new terminal. If that does not help, disconnect the tool and connect it again |
| `400 INVALID_HOST` | The address says `localhost` or a network address. Use `127.0.0.1` |
| `403` with “Smart Flash only serves …” | The tool switched to a model that is not connected. Switch back with `/model` in the tool, or restart it |
| `400 INVALID_MAX_TOKENS` | The requested output is too long. Set it to 65536 or less, or to the limit shown in the panel |
| The chat is too long, such as `prompt is too long` or `context_length_exceeded` | The chat no longer fits the window of this model. Most tools compact it and go on by themselves. In Codex type `/compact`. Gemini CLI has no setting for the window, so start a new chat |
| `413` with “over 64 MB” | A tool sends the whole chat with its pictures again each time, and that got too big. Start a new chat, or send fewer pictures |
| `400 INVALID_REASONING` | The thinking switch and the thinking level contradict each other. Keep only one |
| `400 UNSUPPORTED_REASONING` | This route does not support that thinking level. Xiaomi MiMo can only turn thinking on or off |
| `429` | Read the sentence after it. If every account has reached its limit, it says when they are back. Otherwise no seat came free within about 2 minutes, or you set a limit for this tool. “A retry goes to another account” needs nothing from you. If OpenCode still counts down after you have fixed or added an account, press Esc to stop. Your message returns to the input box, and Enter sends it again |
| `503` | No account can be used. The sentence after it says why and where to click. An OpenCode Go or Ollama Cloud account that is new or was turned on again needs a click on **Overage is off, allow it** first. Plans marked **Not confirmed** have a box to tick on their own account cards |
| A running request broke off for a moment | A chat in DSH needed a seat and none was free, so the external tool gave one up. Most tools retry by themselves. If one stops, tell it to continue |
| "You edited this configuration. Disconnect and reconnect to use the new format." | Settings you edited are not changed by a plugin update. If the old format still works, leave it. Otherwise disconnect and connect again |
| `502`, or requests end up at a company proxy | Your computer uses a proxy. See below |

### Your computer uses a proxy

Some tools send even local requests to the proxy. They fail, and your token may leave the computer. Set an exception before you start the tool:

```powershell
$env:NO_PROXY = '127.0.0.1,localhost'
```

```sh
export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost
```

### One tool takes too much

Limit it with `smart-flash caps`, see the [command-line reference](./CLI-REFERENCE.md#caps). Chats in DSH are not affected.

If the gateway warns that limits may not apply, run `smart-flash caps list` with the current CLI. For an unsupported format, keep the original and switch to a compatible version. If the file is damaged, follow the [recovery instructions](./CLI-REFERENCE.md#caps). Restart the gateway after the repair.

### Why some tools cannot be connected in one click

ForgeCode, PicoClaw, Letta Code, Cherry Studio and the Cline editor extension save keys to disk as plain text. ForgeCode even copies other providers' keys from your environment. We do not want to create that risk for you, so you get steps instead. When you follow them, use only the token of the local gateway, never a provider key.

For PicoClaw, include `"version": 3` in its config. Without it, PicoClaw copies the token into two more files.

## Still stuck

[Open an issue on GitHub](https://github.com/Frogjiangs/dsh-smart-flash/issues/new/choose) with what you did, what you saw and your version numbers.

- You can attach the output of `smart-flash diag`, which leaves out private details. See the [command-line reference](./CLI-REFERENCE.md#where-the-command-is) for how to run it.
- Do not paste raw logs, keys, tokens or screenshots with chats in them.
- For leaked keys, unexpected charges and other security problems, report privately as described in the [security policy](../SECURITY.md).
