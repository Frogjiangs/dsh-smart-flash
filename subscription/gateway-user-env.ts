import { spawn } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import { win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'

type Run = (exe: string, args: string[], opts: {
  env: NodeJS.ProcessEnv; windowsHide: true; stdio: ['pipe', 'pipe', 'ignore']
}) => EventEmitter & { stdin: Writable; stdout: Readable; kill(): boolean; unref(): void }

export interface UserEnv {
  read(name: string): Promise<string>
  replace(name: string, previous: string, next: string): Promise<void>
}

const read = "[Console]::Write([string][Environment]::GetEnvironmentVariable($env:SF_NAME,'User'))"
const edit = [
  '$old = [Console]::ReadLine()', '$next = [Console]::ReadLine()',
  'if ($null -eq $next) { exit 1 }',
  "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  'try {',
  '  if ([string]$key.GetValue($env:SF_NAME,$null,1) -cne $old) { exit 2 }',
  '  if ($next) { $key.SetValue($env:SF_NAME,$next,[Microsoft.Win32.RegistryValueKind]::String) }',
  '  else { $key.DeleteValue($env:SF_NAME,$false) }',
  '  if ([string]$key.GetValue($env:SF_NAME,$null,1) -cne $next) { exit 3 }',
  '} finally { $key.Dispose() }',
  // Only verification decides the result. Broadcasting may wait on unresponsive windows.
  "[Console]::WriteLine('OK'); [Console]::Out.Flush()",
  "Add-Type -Namespace SmartFlash -Name Changes -MemberDefinition @'",
  '[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]',
  'public static extern IntPtr SendMessageTimeout(IntPtr h, uint msg, UIntPtr w, string text, uint flags, uint ms, out UIntPtr result);',
  "'@",
  '$r = [UIntPtr]::Zero',
  "[void][SmartFlash.Changes]::SendMessageTimeout([IntPtr]65535,26,[UIntPtr]::Zero,'Environment',2,1000,[ref]$r)",
].join('\n')

// Tokens travel only over private pipes. Never forward PowerShell diagnostics or spawn errors.
export function windowsUserEnv(run: Run = spawn, root = process.env.SystemRoot): UserEnv {
  function execute(name: string, code: string, input: string) {
    return new Promise<string>((resolve, reject) => {
      const fail = () => reject(Error('ENV_FAILED'))
      if (!root || !/^SMART_FLASH_[A-Z0-9_]+_TOKEN$/.test(name)) return fail()
      try {
        const exe = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const child = run(exe, ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'\n" + code], {
          env: { SystemRoot: root, SF_NAME: name, TEMP: process.env.TEMP, TMP: process.env.TMP },
          windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        })
        const timer = setTimeout(() => { child.kill(); fail() }, 60_000)
        timer.unref()
        let output = ''
        child.once('error', fail)
        child.stdin.once('error', fail)
        child.stdout.once('error', fail)
        child.stdout.on('data', chunk => {
          output += chunk
          if (code === edit && /^OK\r?\n/.test(output)) {
            resolve('')
            child.stdout.destroy()
            child.unref()
          }
        })
        child.once('close', status => {
          clearTimeout(timer)
          if (status === 0 && code === read) resolve(output)
          else fail()
        })
        child.stdin.end(input)
      } catch { fail() }
    })
  }
  return {
    read: name => execute(name, read, ''),
    async replace(name, previous, next) { await execute(name, edit, previous + '\n' + next + '\n') },
  }
}
