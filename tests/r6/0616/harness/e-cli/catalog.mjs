const original = 'claude-code codex-cli opencode cline aider continue zed roo-code cursor windsurf t3-code generic'
const additions = [
  'gemini-cli crush goose qwen-code droid openhands plandex mistral-vibe kimi-cli forgecode letta-code codebuddy iflow',
  'kilo-code copilot-byok jetbrains-ai avante-nvim codecompanion-nvim gptel void trae qoder warp',
  'openclaw nanoclaw zeroclaw cherry-studio nanobot picoclaw amp augment kiro antigravity',
  'copilot-cli rovo-dev amazon-q claude-desktop',
  'junie-cli command-code mimo-code grok-build codewhale nanocoder open-interpreter deepagents jcode',
  'openclaude gajae-code docker-agent octofriend mini-swe-agent zoo-code toad ironclaw nullclaw qwenpaw workbuddy',
]
export const expectedIds = [original, 'hermes pi oh-my-pi', ...additions].join(' ').split(' ')
