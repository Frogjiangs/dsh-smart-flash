// Shared by the CLI and the browser formatter. Only data and lookups live here.
const chat = ['chat']
const compatible = ['chat', 'messages']
const openai = ['chat', 'responses', 'messages']
const all = [...openai, 'gemini']
const shells = ['sh', 'pwsh']

// A row describes its default wire. A rendered guide describes only the selected wire.
// A fixture exercises synthetic client traffic through the gateway, without installing a client.
const fixtureWires = {
  hermes: chat, pi: compatible, 'oh-my-pi': compatible,
  'claude-code': ['messages'], 'codex-cli': ['responses'], 'gemini-cli': ['gemini'],
  opencode: openai, 'kimi-cli': chat,
  cline: chat, 'roo-code': compatible, 'kilo-code': compatible,
  openclaw: chat, nanobot: chat, zeroclaw: chat, continue: chat, 'copilot-byok': chat,
  'avante-nvim': compatible, 'codecompanion-nvim': compatible,
}

// docs/CLIENTS.md lists the client versions used to exchange messages with the gateway.
// A protocol fixture on its own does not qualify a client for this badge.
const realClients = new Set([
  'claude-code', 'codex-cli', 'opencode', 'gemini-cli', 'pi', 'oh-my-pi', 'hermes', 'goose', 'kimi-cli', 'crush',
  'kilo-code', 'qwen-code', 'droid', 'mimo-code', 'codewhale', 'codebuddy', 'nanocoder', 'grok-build', 'command-code',
  'junie-cli', 'openclaw', 'zeroclaw', 'mistral-vibe', 'nanobot', 'aider', 'picoclaw', 'forgecode', 'copilot-cli', 'continue',
  'openhands', 'letta-code', 'cline', 'copilot-byok', 'open-interpreter', 'deepagents', 'jcode',
  'gajae-code', 'docker-agent', 'octofriend', 'mini-swe-agent', 'nullclaw', 'zed', 'openclaude',
])

// The service ended or the project stopped. Kept for people who still have one installed.
const retired = new Set(['iflow', 'roo-code', 'plandex', 'void'])

// Wire order is significant. The first entry is the default. ACP and MCP have none.
const clients = [
  ['claude-code', 'Claude Code', 'cli', ['messages'], ['claude'], shells],
  ['codex-cli', 'Codex CLI', 'cli', ['responses'], ['codex'], shells, 'toml'],
  ['gemini-cli', 'Gemini CLI', 'cli', ['gemini'], ['gemini'], shells],
  ['opencode', 'OpenCode', 'cli', openai, [], [], 'json'],
  ['crush', 'Crush', 'cli', compatible, ['charm-crush'], [], 'json'],
  ['goose', 'Goose', 'cli', compatible, ['block-goose'], [], 'json'],
  ['aider', 'Aider', 'cli', chat, [], shells, 'yaml'],
  ['qwen-code', 'Qwen Code', 'cli', ['chat', 'messages', 'gemini'], ['qwen'], [], 'json'],
  ['droid', 'Factory Droid', 'cli', openai, ['factory-droid'], [], 'json'],
  ['pi', 'Pi', 'cli', all, ['pi-coding-agent', 'pi-mono'], [], 'json'],
  ['openhands', 'OpenHands', 'cli', chat, [], shells],
  ['plandex', 'Plandex', 'cli', chat],
  ['mistral-vibe', 'Mistral Vibe', 'cli', chat, ['vibe'], [], 'toml'],
  ['hermes', 'Hermes Agent', 'cli', openai, ['hermes-agent', 'nous-hermes'], shells, 'yaml'],
  ['oh-my-pi', 'Oh My Pi', 'cli', all, ['omp'], [], 'yaml'],
  ['kimi-cli', 'Kimi Code CLI', 'cli', chat, ['kimi', 'kimi-code'], shells, 'toml'],
  ['forgecode', 'ForgeCode', 'cli', chat, ['forge']],
  ['letta-code', 'Letta Code', 'cli', chat, ['letta']],
  ['codebuddy', 'CodeBuddy CLI', 'cli', chat, ['codebuddy-cli'], shells, 'json'],
  ['iflow', 'iFlow CLI', 'cli', chat, ['iflow-cli']],
  // Aligns the short name junie with Junie CLI (matching Harness Bridge v0.5.14); jetbrains remains on jetbrains-ai.
  ['junie-cli', 'Junie CLI', 'cli', ['chat', 'responses'], ['junie'], [], 'json'],
  ['command-code', 'Command Code', 'cli', ['chat', 'responses'], [], [], 'json'],
  ['mimo-code', 'MiMo Code', 'cli', compatible, [], [], 'json'],
  ['grok-build', 'Grok Build', 'cli', chat, [], shells, 'toml'],
  ['codewhale', 'Codewhale', 'cli', openai, [], shells, 'toml'],
  ['nanocoder', 'Nanocoder', 'cli', chat, [], [], 'json'],
  ['copilot-cli', 'GitHub Copilot CLI', 'cli', openai, ['github-copilot-cli'], shells],
  ['cline', 'Cline CLI', 'cli', chat, ['cline-cli'], shells, 'json'],
  ['open-interpreter', 'Open Interpreter', 'cli', ['responses', 'chat'], ['interpreter'], [], 'toml'],
  ['deepagents', 'Deep Agents Code', 'cli', compatible, ['dcode', 'deepagents-code'], [], 'toml'],
  ['jcode', 'jcode', 'cli', chat, [], [], 'toml'],
  // The OpenClaude Gemini provider speaks OpenAI Chat, not generateContent.
  ['openclaude', 'OpenClaude', 'cli', ['messages', 'chat', 'responses'], ['open-claude'], shells],
  ['gajae-code', 'Gajae-Code', 'cli', all, ['gjc', 'gajae'], [], 'yaml'],
  ['docker-agent', 'Docker Agent', 'cli', openai, ['cagent'], shells, 'yaml'],
  ['octofriend', 'Octofriend', 'cli', openai, ['octo'], [], 'json'],
  ['mini-swe-agent', 'mini-SWE-agent', 'cli', openai, ['mini', 'mswea'], shells, 'yaml'],

  ['roo-code', 'Roo Code', 'ext', compatible, ['roo']],
  ['zoo-code', 'Zoo Code', 'ext', compatible, ['zoo', 'zoocode']],
  ['kilo-code', 'Kilo Code', 'ext', compatible, ['kilo'], [], 'json'],
  ['continue', 'Continue', 'ext', compatible, [], [], 'yaml'],
  ['copilot-byok', 'VS Code Copilot', 'ext', openai, ['vscode-copilot', 'copilot', 'vscode'], [], 'json'],
  ['jetbrains-ai', 'JetBrains AI Assistant', 'ext', chat, ['jetbrains']],
  ['avante-nvim', 'avante.nvim', 'ext', compatible, ['avante', 'mcphub-nvim', 'neovim', 'nvim']],
  ['codecompanion-nvim', 'CodeCompanion.nvim', 'ext', compatible, ['codecompanion']],
  ['gptel', 'Emacs gptel', 'ext', compatible, ['emacs-gptel']],

  ['zed', 'Zed', 'ide', openai, [], shells, 'json'],
  ['void', 'Void', 'ide', chat, ['void-editor']],
  ['trae', 'Trae', 'ide', compatible],
  ['t3-code', 'T3 Code', 'ide', [], ['t3']],
  ['qoder', 'Qoder CLI', 'ide', [], ['qoder-cli', 'qoder-ide']],
  ['toad', 'Toad', 'ide', [], ['toad-acp']],
  ['warp', 'Warp', 'ide', chat, ['warp-ai', 'warp-terminal']],

  ['openclaw', 'OpenClaw', 'framework', all, [], [], 'json'],
  ['generic', 'Generic SDK client', 'framework', all, [], shells],
  ['nanoclaw', 'NanoClaw', 'framework', compatible],
  ['zeroclaw', 'ZeroClaw', 'framework', chat, [], shells, 'toml'],
  ['cherry-studio', 'Cherry Studio', 'framework', ['chat', 'messages', 'gemini'], ['cherrystudio', 'cherry']],
  ['nanobot', 'HKUDS nanobot', 'framework', chat, ['hkuds-nanobot'], [], 'json'],
  ['picoclaw', 'PicoClaw', 'framework', chat],
  ['ironclaw', 'IronClaw', 'framework', compatible, ['near-ironclaw'], shells],
  ['nullclaw', 'NullClaw', 'framework', ['messages'], [], shells, 'json'],
  ['qwenpaw', 'QwenPaw', 'framework', openai, ['copaw']],
  ['workbuddy', 'WorkBuddy', 'framework', chat],

  ['amp', 'Amp', 'mcp', [], ['sourcegraph-amp']],
  ['augment', 'Augment Code / Auggie CLI', 'mcp', [], ['auggie', 'augment-cli', 'augment-code']],
  ['cursor', 'Cursor', 'mcp', []],
  ['windsurf', 'Windsurf', 'mcp', []],
  ['kiro', 'Kiro', 'mcp', [], ['kiro-cli']],
  ['antigravity', 'Antigravity', 'mcp', [], ['agy', 'antigravity-ide', 'antigravity-cli', 'antigravity-app']],
  ['rovo-dev', 'Atlassian Rovo Dev', 'mcp', [], ['rovodev', 'atlassian-rovo']],
  ['amazon-q', 'Amazon Q Developer CLI', 'mcp', [], ['q-cli', 'amazon-q-cli']],
  ['claude-desktop', 'Claude Desktop', 'mcp', []],
]

const notes = {
  'claude-code': ['Use a local session without a saved API key or a key helper.',
    '使用没有已保存密钥或密钥助手的本机会话。'],
  'codex-cli': ['Add the provider table to $CODEX_HOME/config.toml (default ~/.codex/config.toml). The launch command turns off the built-in web search for this run only.',
    '将提供商表写入 $CODEX_HOME/config.toml（默认 ~/.codex/config.toml）。启动命令仅为本次运行关闭自带的联网搜索。'],
  'gemini-cli': ['Use API-key mode with Gemini v1beta enabled. Check that auxiliary requests also stay local. Skip OAuth and Vertex.',
    '在网关启用 Gemini v1beta 后使用 API 密钥模式，确认辅助请求也留在本机。请勿用 OAuth 或 Vertex 模式。'],
  opencode: ['Merge into ~/.config/opencode/opencode.json. For legacy Chat use --opencode-version 1.',
    '合并到 ~/.config/opencode/opencode.json。旧版 Chat 请加 --opencode-version 1。'],
  crush: ['Add a separate provider in ~/.config/crush/crush.json. Leave built-in credentials alone.',
    '在 ~/.config/crush/crush.json 中添加独立提供商，保留内置凭据。'],
  goose: ['Save as smart_flash.json in ~/.config/goose/custom_providers, or %APPDATA%/Block/goose/config/custom_providers on Windows.',
    '在 ~/.config/goose/custom_providers 中保存为 smart_flash.json。Windows 目录为 %APPDATA%/Block/goose/config/custom_providers。'],
  aider: ['Add the model to ~/.aider.model.settings.yml. The launch command supplies the key to Aider only.',
    '在 ~/.aider.model.settings.yml 中添加模型。启动命令仅向 Aider 传递密钥。'],
  'qwen-code': ['Append the entry to the matching modelProviders list in ~/.qwen/settings.json. Keep the saved auth type and model.',
    '把条目追加到 ~/.qwen/settings.json 中对应的 modelProviders 列表，保留原有的认证类型和默认模型。'],
  droid: ['Add the customModels entry to ~/.factory/settings.json on builds with environment expansion.',
    '在支持环境变量展开的版本中，把 customModels 条目加入 ~/.factory/settings.json。'],
  pi: [
    'Use ~/.pi/agent/models.json for @earendil-works/pi-coding-agent. Export the token before starting Pi. MCP configuration lives in ~/.pi/agent/mcp.json or .pi/mcp.json. For adapter builds use pi install npm:pi-mcp-adapter and ~/.config/mcp/mcp.json.',
    '@earendil-works/pi-coding-agent 使用 ~/.pi/agent/models.json。启动 Pi 前先设置令牌环境变量。MCP 配置位于 ~/.pi/agent/mcp.json 或 .pi/mcp.json。适配器版可用 pi install npm:pi-mcp-adapter 和 ~/.config/mcp/mcp.json。',
  ],
  openhands: ['Run OpenHands in the same network namespace as the gateway. A separate container has its own loopback.',
    '让 OpenHands 和网关共用网络命名空间。独立容器的回环地址只指向容器自身。'],
  plandex: ['Plandex Cloud began winding down on October 3, 2025, and the project has not been updated since. For an existing local server, use plandex models custom. Windows requires WSL2.',
    'Plandex Cloud 已于 2025 年 10 月 3 日开始停止服务，项目此后没有更新。已有本机服务的，可用 plandex models custom 配置。Windows 需要 WSL2。'],
  'mistral-vibe': ['Save as ~/.vibe/config.d/smart-flash.toml.', '保存为 ~/.vibe/config.d/smart-flash.toml。'],
  cline: ['For the Cline command line. It gets a settings file of its own, used only by the launch command, so your Cline settings stay as they are. The editor extension saves keys as plain text and is not set up automatically.',
    '用于 Cline 命令行版。它使用单独的设置文件，只有启动命令会用到，你原来的 Cline 设置不变。编辑器扩展会明文保存密钥，因此不自动配置。'],
  'roo-code': ['The Roo Code extension shut down on May 15, 2026. These settings are for an existing installation. Use zoo-code (Zoo Code) or Cline instead.',
    'Roo Code 扩展已于 2026 年 5 月 15 日停止服务，以下设置仅供已安装的版本使用。请改用 zoo-code（Zoo Code）或 Cline。'],
  'zoo-code': ['Official community successor to Roo Code. Paste the token in the Zoo Code sidebar so VS Code stores it in SecretStorage. Never put a token in auto-import JSON.',
    'Roo Code 的官方社区继任者。请在 Zoo Code 侧边栏粘贴令牌以存入 VS Code 加密存储，切勿将令牌写入自动导入 JSON。'],
  'kilo-code': ['Add the provider to ~/.config/kilo/kilo.json, or to ~/.config/kilo/kilo.jsonc if it already exists.',
    '把提供商添加到 ~/.config/kilo/kilo.json。若已有 ~/.config/kilo/kilo.jsonc，则添加到该文件。'],
  continue: ['Select Smart Flash in Continue CLI (~/.continue/config.yaml; pass --config ~/.continue/config.yaml on fresh installs so ambient ANTHROPIC_API_KEY is not written to disk). Inline mcpServers: is preserved; IDE secrets resolve separately. Never put a temporary key in .env.',
    '在 Continue CLI（~/.continue/config.yaml）中选择 Smart Flash；首次运行请传 --config ~/.continue/config.yaml，避免环境中的 ANTHROPIC_API_KEY 被写入配置文件。保留内联 mcpServers:；IDE 单独解析密钥，请勿把临时密钥写入 .env。'],
  'copilot-byok': ['Adds one model group to Code/User/chatLanguageModels.json and enables chat.agentHost.byokModels.enabled in Code/User/settings.json. Paste the token once in VS Code, which keeps it in encrypted storage, and use the default Copilot agent.',
    '在 Code/User/chatLanguageModels.json 中加一组模型，并在 Code/User/settings.json 中启用 chat.agentHost.byokModels.enabled。令牌在 VS Code 里粘贴一次由其加密保存，直接配合默认 Copilot 模式使用。'],
  'jetbrains-ai': ['Assign the model in AI Assistant > Providers & API keys. For Junie use local Bridge MCP in ~/.junie/mcp/mcp.json.',
    '在 AI Assistant > Providers & API keys 中分配模型。Junie 请在 ~/.junie/mcp/mcp.json 配置本机 Bridge MCP。'],
  zed: ['Add smart_flash under language_models in settings.json. Launch Zed with the key in its environment.',
    '在 settings.json 的 language_models 下添加 smart_flash。启动时通过环境变量向 Zed 传递密钥。'],
  void: ['The version of Void built on VS Code has been retired. These settings are for an existing installation. Add the model under Models. MCP uses mcp.json.',
    '基于 VS Code 的旧版 Void 已停止更新，以下设置仅供已安装的版本使用。在 Models 中添加模型，MCP 使用 mcp.json。'],
  trae: ['Turn off Auto Mode. Confirm the model runs locally first. Otherwise use only local Harness Bridge MCP over stdio.',
    '关闭 Auto Mode，先确认请求由本机进程发送。无法确认时仅通过 stdio 使用本机 Harness Bridge MCP。'],
  't3-code': ['Choose a local ACP child in Settings > Providers and apply that child’s recipe.',
    '在设置的提供商列表中选择本机 ACP 子进程，并使用相应客户端指南。'],
  openclaw: ['Add models.providers.smart-flash with an environment reference. Merge JSON5 files manually to keep comments.',
    '在 models.providers.smart-flash 中引用环境变量。请手动合并 JSON5 文件以保留注释。'],
  generic: ['Use the selected SDK in the child process. Send one authentication header and keep the key out of URLs.',
    '在子进程中使用所选 SDK，只发送一个认证请求头，避免把密钥放入网址。'],
  amp: ['Use amp.mcpServers in ~/.config/amp/settings.json.', '在 ~/.config/amp/settings.json 中使用 amp.mcpServers。'],
  augment: ['Use mcpServers in ~/.augment/settings.json for Augment or Auggie.',
    'Augment 和 Auggie 使用 ~/.augment/settings.json 中的 mcpServers。'],
  cursor: ['Use ~/.cursor/mcp.json. Leave the cloud model URL unchanged.', '使用 ~/.cursor/mcp.json，保留云模型的原地址。'],
  windsurf: ['Open ~/.codeium/windsurf/mcp_config.json from Cascade.', '从 Cascade 打开 ~/.codeium/windsurf/mcp_config.json。'],
  kiro: ['Enable the server in ~/.kiro/settings/mcp.json.', '在 ~/.kiro/settings/mcp.json 中启用服务。'],
  antigravity: ['Use ~/.gemini/config/mcp_config.json. Only stdio and Streamable HTTP are supported.',
    '使用 ~/.gemini/config/mcp_config.json。仅支持 stdio 和 Streamable HTTP。'],
  hermes: ['Use ~/.hermes/config.yaml or %LOCALAPPDATA%/hermes/config.yaml on Windows. Select custom:smart_flash. If a new token gets a 401, wait for Hermes to finish, run hermes gateway stop, then relaunch from this terminal. For MCP use hermes mcp add dsh-bridge -- ... or mcp_servers: in the same file.',
    '配置在 ~/.hermes/config.yaml，Windows 在 %LOCALAPPDATA%/hermes/config.yaml。选 custom:smart_flash。如果换令牌后报 401，等 Hermes 的任务完成，运行 hermes gateway stop，再从当前终端启动。MCP 可用 hermes mcp add dsh-bridge -- ... 或同一文件里的 mcp_servers:。'],
  'oh-my-pi': ['Use ~/.omp/agent/models.yml in the default profile. Set the named environment variable before starting omp. Check the entry with omp models smart-flash.',
    '默认配置文件为 ~/.omp/agent/models.yml。启动 omp 前先设置令牌环境变量，用 omp models smart-flash 检查模型。'],
  'kimi-cli': ['Add both tables to ~/.kimi-code/config.toml.', '把两张表都添加到 ~/.kimi-code/config.toml。'],
  'junie-cli': ['Save as ~/.junie/models/smart-flash.json. The file name is the profile name.',
    '保存为 ~/.junie/models/smart-flash.json，文件名就是配置名。'],
  'command-code': ['Add the provider to ~/.commandcode/providers.json.', '把提供商添加到 ~/.commandcode/providers.json。'],
  'mimo-code': ['Add the provider to the existing file in ~/.config/mimocode, or create mimocode.jsonc there.',
    '把提供商添加到 ~/.config/mimocode 中已有的配置文件。没有配置文件时新建 mimocode.jsonc。'],
  'grok-build': ['Add the table to ~/.grok/config.toml.', '把表添加到 ~/.grok/config.toml。'],
  codewhale: ['Add the table to ~/.codewhale/config.toml.', '把表添加到 ~/.codewhale/config.toml。'],
  nanocoder: ['Add the provider to agents.config.json in ~/.config/nanocoder (Linux), ~/Library/Preferences/nanocoder (macOS) or %APPDATA%/nanocoder (Windows).',
    '把提供商添加到 agents.config.json。目录为 ~/.config/nanocoder（Linux）、~/Library/Preferences/nanocoder（macOS）或 %APPDATA%/nanocoder（Windows）。'],
  forgecode: ['Choose Settings > Providers > Add, OpenAI Chat and environment variable authentication.',
    '在 Settings > Providers > Add 中选择 OpenAI Chat 和环境变量认证。'],
  'letta-code': ['Letta Code saves the key as plain text in ~/.letta/lc-local-backend/providers/auth.json, so it is not set up automatically.',
    'Letta Code 会把密钥明文存进 ~/.letta/lc-local-backend/providers/auth.json，因此不自动配置。'],
  codebuddy: ['Merge the model into ~/.codebuddy/models.json. MCP uses ~/.codebuddy/mcp.json.',
    '将模型合并到 ~/.codebuddy/models.json。MCP 使用 ~/.codebuddy/mcp.json。'],
  iflow: ['iFlow CLI shut down on April 17, 2026. These settings are for an existing installation (~/.iflow/settings.json).',
    'iFlow CLI 已于 2026 年 4 月 17 日停止服务。以下设置仅供已安装的版本使用（~/.iflow/settings.json）。'],
  'avante-nvim': ['Add the provider to avante.nvim. For MCP use mcphub-nvim (~/.config/mcphub/servers.json).',
    '在 avante.nvim 中添加提供商。MCP 用 mcphub-nvim（~/.config/mcphub/servers.json）。'],
  'codecompanion-nvim': ['Register the HTTP adapter in CodeCompanion. For MCP use mcphub-nvim (~/.config/mcphub/servers.json).',
    '在 CodeCompanion 注册 HTTP 适配器。MCP 用 mcphub-nvim（~/.config/mcphub/servers.json）。'],
  gptel: ['Evaluate this backend in the current Emacs session and select SmartFlash in gptel.',
    '在当前 Emacs 会话中执行配置，在 gptel 选择 SmartFlash。'],
  qoder: ['Use the local ACP integration. Check ~/.qoder/settings.json for Bridge MCP.',
    '使用本机 ACP 集成，在 ~/.qoder/settings.json 中检查 Bridge MCP。'],
  warp: ['Warp accepts public addresses only and rejects this computer, so it cannot use the gateway. MCP uses ~/.warp/.mcp.json.',
    'Warp 只接受公网地址，会拒绝这台电脑的地址，所以接不上网关。MCP 使用 ~/.warp/.mcp.json。'],
  nanoclaw: ['NanoClaw v2 (nanocoai/nanoclaw) keeps credentials in the host vault (OneCLI / Iron Vault) so containers never see keys. Use host.docker.internal if the container does not share host loopback.',
    'NanoClaw v2（nanocoai/nanoclaw）通过宿主机凭证代理（OneCLI / Iron Vault）保管令牌，容器不接触明文密钥。容器未共享宿主机回环网络时改用 host.docker.internal。'],
  zeroclaw: ['Add [providers.models.custom.smart_flash] to ~/.zeroclaw/config.toml. The launch command supplies the key.',
    '在 ~/.zeroclaw/config.toml 中添加 [providers.models.custom.smart_flash]。启动命令会传递密钥。'],
  'cherry-studio': ['Cherry Studio saves the key as plain text in its own database, so it is not set up automatically. Add a custom provider there if you accept that, or use native MCP for handoff.',
    'Cherry Studio 会把密钥明文存进自己的数据库，因此不自动配置。能接受就在它的设置里添加自定义提供商，或用原生 MCP 交接任务。'],
  nanobot: ['Add the smart_flash provider and preset in ~/.nanobot/config.json with an environment reference. MCP uses tools.mcpServers.',
    '在 ~/.nanobot/config.json 中添加 smart_flash 提供商和预设，以环境变量引用密钥。MCP 使用 tools.mcpServers。'],
  picoclaw: ['Add the model to ~/.picoclaw/config.json. For MCP use tools.mcp.servers.',
    '在 ~/.picoclaw/config.json 中添加模型。MCP 使用 tools.mcp.servers。'],
  'copilot-cli': ['The launch command uses the local gateway in offline mode and clears GitHub sign-in variables for that run. Nothing in ~/.copilot changes. MCP uses ~/.copilot/mcp-config.json.',
    '启动命令以离线模式连接本机网关，并仅为本次运行清除 GitHub 登录变量，不改 ~/.copilot 中的设置。MCP 使用 ~/.copilot/mcp-config.json。'],
  'open-interpreter': ['Add the provider table to ~/.openinterpreter/config.toml. The launch command turns off shell snapshots, which would otherwise save the token to disk.',
    '把提供商表添加到 ~/.openinterpreter/config.toml。启动命令会关闭终端快照，否则令牌会被写入磁盘。'],
  deepagents: ['Add the provider tables to ~/.deepagents/config.toml. Your default model stays the same.',
    '把提供商表添加到 ~/.deepagents/config.toml，默认模型不变。'],
  jcode: ['Add the provider table to ~/.jcode/config.toml. Your default provider stays the same.',
    '把提供商表添加到 ~/.jcode/config.toml，默认提供商不变。'],
  'rovo-dev': ['Set transport to "stdio" in ~/.rovodev/mcp.json.', '在 ~/.rovodev/mcp.json 中将 transport 设为 "stdio"。'],
  'amazon-q': ['Use ~/.aws/amazonq/mcp.json.', '使用 ~/.aws/amazonq/mcp.json。'],
  'claude-desktop': ['Use mcpServers in claude_desktop_config.json.', '在 claude_desktop_config.json 中使用 mcpServers。'],
  openclaude: ['Pure environment-variable launch for @twigpine/openclaude (~/.openclaude, separate from ~/.claude). No settings file changes.',
    '用于 @twigpine/openclaude 的纯环境变量启动（~/.openclaude，与 ~/.claude 隔离），不改动配置文件。'],
  'gajae-code': ['Adds smart-flash to ~/.gjc/agent/models.yml with an environment variable name only.',
    '在 ~/.gjc/agent/models.yml 中添加 smart-flash，只写环境变量名，不落盘明文密钥。'],
  'docker-agent': ['Adds smart_flash to ~/.config/cagent/config.yaml using token_key only.',
    '在 ~/.config/cagent/config.yaml 中添加 smart_flash，仅通过 token_key 引用环境变量。'],
  octofriend: ['Appends Smart Flash to ~/.config/octofriend/octofriend.json5 using env auth.',
    '在 ~/.config/octofriend/octofriend.json5 中追加 Smart Flash，仅通过环境变量名认证。'],
  'mini-swe-agent': ['Writes a key-free YAML to ~/.config/mini-swe-agent/smart-flash.yaml and passes the key only in the launch environment.',
    '将不含密钥的 YAML 写入 ~/.config/mini-swe-agent/smart-flash.yaml，仅在启动命令的子进程环境中传递密钥。'],
  ironclaw: ['Pure environment-variable launch for IronClaw. Requires its local database; a provider saved in the WebUI overrides environment variables.',
    'IronClaw 的纯环境变量启动。需先备好本机数据库；若已在 WebUI 保存固定提供商，其优先级高于环境变量。'],
  nullclaw: ['Adds loopback base_url under models.providers.anthropic in ~/.nullclaw/config.json with no key on disk. Pass ANTHROPIC_API_KEY via the launch command.',
    '在 ~/.nullclaw/config.json 的 models.providers.anthropic 中仅写入回环 base_url，不落盘密钥；启动命令通过 ANTHROPIC_API_KEY 传入令牌。'],
  qwenpaw: ['QwenPaw (formerly CoPaw) saves custom provider keys as plain text in ~/.qwenpaw.secret, so it is not written automatically. Configure it in Settings > Models or use ACP / Bridge MCP.',
    'QwenPaw（原 CoPaw）会把自定义提供商密钥明文存进 ~/.qwenpaw.secret，因此不自动写入。可在 Settings > Models 手动配置或改用 ACP / Bridge MCP。'],
  workbuddy: ['Add the entry to ~/.workbuddy/models.json with the full /v1/chat/completions URL. Verify ${SMART_FLASH_TOKEN} expansion in your build before relying on it.',
    '将条目写入 ~/.workbuddy/models.json（url 需写完整 /v1/chat/completions）。请先在本机桌面版确认 ${SMART_FLASH_TOKEN} 占位符展开正常。'],
  toad: ['Universal ACP terminal frontend. Run a configured local ACP child or use local Harness Bridge MCP over stdio.',
    '通用 ACP 终端前端。可直接运行已配好的本机 ACP 子进程，或通过本机 Harness Bridge MCP 的 stdio 连接交接任务。'],
}

function buildCatalog(zh) {
  return Object.freeze(clients.map(([id, name, category, wires, aliases = [], supported = [], format]) => {
    const transport = category === 'mcp' ? 'bridge-mcp' : wires.length ? 'http' : 'acp'
    const tested = Object.freeze(fixtureWires[id] ?? [])
    const label = zh && id === 'generic' ? '通用兼容客户端' : name
    return Object.freeze({
      id, label, category, transport, ...(retired.has(id) && { retired: true }), realClientTested: realClients.has(id), aliases: Object.freeze(aliases), recipe: id,
      wires: Object.freeze(wires), defaultWire: wires[0] ?? null, shells: Object.freeze(supported),
      ...(format && { patch: format }), writeFormats: Object.freeze(format ? [format] : []),
      fixtureWires: tested, status: tested.includes(wires[0]) ? 'fixture' : 'guide',
      noteKey: id, note: notes[id][zh ? 1 : 0],
    })
  }))
}

export const HARNESS_ROWS = buildCatalog(false)
export const HARNESS_IDS = Object.freeze(HARNESS_ROWS.map(row => row.id))
const localizedRows = buildCatalog(true)

export function listHarnesses({ category, lang } = {}) {
  const rows = lang === 'zh' ? localizedRows : HARNESS_ROWS
  return category === undefined ? rows : Object.freeze(rows.filter(row => row.category === category))
}

export function getHarness(id, lang = 'en') {
  if (typeof id !== 'string') return undefined
  const input = id.trim().toLowerCase()
  const key = input === '赫尔墨斯' ? 'hermes' : input
  return listHarnesses({ lang }).find(row => row.id === key || row.aliases.includes(key))
}
