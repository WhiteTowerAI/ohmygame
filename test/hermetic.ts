// Runs before each test file: takes model providers' keys, addresses and model choices out of the environment the
// tests (and the engines, agents and `omg` they start) inherit. A session started from an agent has its own
// ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN: a fake agent once sent a real request with them (M29).
const PROVIDER = /^(ANTHROPIC|OPENAI|CODEX|GEMINI|GOOGLE|GROQ|MISTRAL|MOONSHOT|DEEPSEEK|XAI|OPENROUTER|MINIMAX|ZAI|AZURE_OPENAI|AWS_BEARER_TOKEN|OPENCODE|KIMI|QWEN_TOKEN_PLAN|XIAOMI|ANT_LING|FIREWORKS|TOGETHER|CEREBRAS|NVIDIA|BASETEN|META|AI_GATEWAY|CLOUDFLARE|COPILOT_GITHUB|OMG_PROVIDER_KEY)_|^HF_TOKEN$|^(CLAUDECODE|CLAUDE_CODE_.+)$|^(OMG_POSTHOG_KEY|OMG_POSTHOG_HOST|OMG_SENTRY_DSN|OMG_NO_TELEMETRY|DO_NOT_TRACK)$/;
for (const name of Object.keys(process.env)) if (PROVIDER.test(name)) delete process.env[name];

// OhMyGame's plugin index is on by default: tests use the fake one (fakePluginIndex) or none.
process.env.OMG_PLUGINS_URL = "off";

// The local game service prefers the app's port when it is free; engines of test files running at once would all find
// it free and one would fail to take it.
process.env.OMG_GAME_SERVICE_PORT = "0";

// Windows may name the temp folder by its short 8.3 name (C:\Users\RUNNER~1\…), which programs then report by its
// long one: the tests, and what they start, use the long name.
if (process.platform === "win32") {
  const { realpathSync } = await import("node:fs");
  const { default: os } = await import("node:os");
  process.env.TEMP = process.env.TMP = realpathSync.native(os.tmpdir());
  // Windows names it Path; a test's { ...process.env, PATH } would hold both, and a program gets either. One name.
  const search = process.env.PATH;
  delete process.env.PATH;
  process.env.PATH = search;
}
