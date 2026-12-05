// Runs before each test file: takes model providers' keys, addresses and model choices out of the environment the
// tests (and the engines, agents and `omg` they start) inherit. A session started from an agent has its own
// ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN: a fake agent once sent a real request with them (M29).
const PROVIDER = /^(ANTHROPIC|OPENAI|CODEX|GEMINI|GOOGLE|GROQ|MISTRAL|MOONSHOT|DEEPSEEK|XAI|OPENROUTER|MINIMAX|AZURE_OPENAI|AWS_BEARER_TOKEN)_|^(CLAUDECODE|CLAUDE_CODE_.+)$/;
for (const name of Object.keys(process.env)) if (PROVIDER.test(name)) delete process.env[name];
