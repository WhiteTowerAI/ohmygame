// Logos from LobeHub's icon set (MIT), as OhMyGame's provider-icons.ts has them; one-colour ones follow the theme.
// Settings › Providers and the model picker show them; the agents' own (Claude Code, Codex) head their models.
import antGroup from "./antgroup-color.svg";
import anthropic from "./anthropic.svg";
import antigravity from "./antigravity-color.svg";
import azureAI from "./azureai-color.svg";
import baseten from "./baseten.svg";
import bedrock from "./bedrock-color.svg";
import cerebras from "./cerebras-color.svg";
import claudeCode from "./claudecode-color.svg";
import cloudflare from "./cloudflare-color.svg";
import codebuddy from "./codebuddy-color.svg";
import codex from "./codex-color.svg";
import commandCode from "./commandcode.svg";
import deepseek from "./deepseek-color.svg";
import elevenlabs from "./elevenlabs.svg";
import fal from "./fal-color.svg";
import fireworks from "./fireworks-color.svg";
import fishAudio from "./fishaudio.svg";
import githubCopilot from "./githubcopilot.svg";
import google from "./google-color.svg";
import groq from "./groq.svg";
import huggingFace from "./huggingface-color.svg";
import hyper3d from "./hyper3d.png";
import kimi from "./kimi-color.svg";
import lmstudio from "./lmstudio.svg";
import meshy from "./meshy-color.svg";
import meta from "./meta-color.svg";
import minimax from "./minimax-color.svg";
import mistral from "./mistral-color.svg";
import moonshot from "./moonshot.svg";
import nvidia from "./nvidia-color.svg";
import ollama from "./ollama.svg";
import openai from "./openai.svg";
import opencode from "./opencode.svg";
import openrouter from "./openrouter.svg";
import pi from "./pi-color.svg";
import qwen from "./qwen-color.svg";
import together from "./together-color.svg";
import tripo from "./tripo-color.svg";
import vercel from "./vercel.svg";
import vertexAI from "./vertexai-color.svg";
import volcengine from "./volcengine-color.svg";
import voxa3d from "./voxa3d.svg";
import xai from "./xai.svg";
import xiaomi from "./xiaomimimo.svg";
import zai from "./zai.svg";
import zhipu from "./zhipu-color.svg";

export interface ProviderIcon {
  src: string;
  tone: "color" | "monochrome" | "dark-invert";
}

const color = (src: string): ProviderIcon => ({ src, tone: "color" });
const monochrome = (src: string): ProviderIcon => ({ src, tone: "monochrome" });
const darkInvert = (src: string): ProviderIcon => ({ src, tone: "dark-invert" });

export const PROVIDER_ICONS: Readonly<Partial<Record<string, ProviderIcon>>> = {
  "amazon-bedrock": color(bedrock),
  "ant-ling": color(antGroup),
  openai: monochrome(openai),
  anthropic: monochrome(anthropic),
  azure: color(azureAI),
  baseten: monochrome(baseten),
  cerebras: color(cerebras),
  cloudflare: color(cloudflare),
  google: color(google),
  "google-vertex": color(vertexAI),
  openrouter: monochrome(openrouter),
  deepseek: color(deepseek),
  fal: color(fal),
  fireworks: color(fireworks),
  "github-copilot": monochrome(githubCopilot),
  huggingface: color(huggingFace),
  "kimi-coding": darkInvert(kimi),
  lmstudio: monochrome(lmstudio),
  meta: color(meta),
  nvidia: color(nvidia),
  ollama: monochrome(ollama),
  qwen: color(qwen),
  together: color(together),
  "vercel-ai-gateway": monochrome(vercel),
  volcengine: color(volcengine),
  minimax: color(minimax),
  elevenlabs: monochrome(elevenlabs),
  "fish-audio": monochrome(fishAudio),
  meshy: color(meshy),
  tripo: color(tripo),
  hyper3d: monochrome(hyper3d),
  voxa3d: monochrome(voxa3d),
  xai: monochrome(xai),
  xiaomi: monochrome(xiaomi),
  mistral: color(mistral),
  groq: monochrome(groq),
  moonshot: monochrome(moonshot),
  zhipu: color(zhipu),
  zai: monochrome(zai),
  // The agents, keyed by their names in `omg chat list`.
  claude: color(claudeCode),
  codex: color(codex),
  pi: color(pi),
  antigravity: color(antigravity),
  opencode: monochrome(opencode),
  codebuddy: color(codebuddy),
  "command-code": monochrome(commandCode),
};

export { AGGREGATOR_PROVIDERS, displayModelName, mediaModelName, modelIconProvider, modelVendorLabel, providerLabel, vendorOf } from "./vendor.ts";
