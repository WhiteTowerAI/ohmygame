// Logos from LobeHub's icon set (MIT), as OhMyGame's provider-icons.ts has them; one-colour ones follow the theme.
// Settings › Providers and the model picker show them; the agents' own (Claude Code, Codex) head their models.
import anthropic from "./anthropic.svg";
import antigravity from "./antigravity-color.svg";
import claudeCode from "./claudecode-color.svg";
import codebuddy from "./codebuddy-color.svg";
import codex from "./codex-color.svg";
import commandCode from "./commandcode.svg";
import pi from "./pi-color.svg";
import deepseek from "./deepseek-color.svg";
import elevenlabs from "./elevenlabs.svg";
import fal from "./fal-color.svg";
import fishAudio from "./fishaudio.svg";
import google from "./google-color.svg";
import groq from "./groq.svg";
import hyper3d from "./hyper3d.png";
import lmstudio from "./lmstudio.svg";
import meshy from "./meshy-color.svg";
import minimax from "./minimax-color.svg";
import mistral from "./mistral-color.svg";
import moonshot from "./moonshot.svg";
import ollama from "./ollama.svg";
import openai from "./openai.svg";
import opencode from "./opencode.svg";
import openrouter from "./openrouter.svg";
import tripo from "./tripo-color.svg";
import volcengine from "./volcengine-color.svg";
import xai from "./xai.svg";
import zai from "./zai.svg";
import zhipu from "./zhipu-color.svg";

export interface ProviderIcon {
  src: string;
  tone: "color" | "monochrome";
}

const color = (src: string): ProviderIcon => ({ src, tone: "color" });
const monochrome = (src: string): ProviderIcon => ({ src, tone: "monochrome" });

export const PROVIDER_ICONS: Readonly<Partial<Record<string, ProviderIcon>>> = {
  openai: monochrome(openai),
  anthropic: monochrome(anthropic),
  google: color(google),
  openrouter: monochrome(openrouter),
  deepseek: color(deepseek),
  fal: color(fal),
  volcengine: color(volcengine),
  minimax: color(minimax),
  elevenlabs: monochrome(elevenlabs),
  "fish-audio": monochrome(fishAudio),
  meshy: color(meshy),
  tripo: color(tripo),
  hyper3d: monochrome(hyper3d),
  xai: monochrome(xai),
  mistral: color(mistral),
  groq: monochrome(groq),
  moonshot: monochrome(moonshot),
  zhipu: color(zhipu),
  zai: monochrome(zai),
  ollama: monochrome(ollama),
  lmstudio: monochrome(lmstudio),
  // The agents, keyed by their names in `omg chat list`.
  claude: color(claudeCode),
  codex: color(codex),
  pi: color(pi),
  antigravity: color(antigravity),
  opencode: monochrome(opencode),
  codebuddy: color(codebuddy),
  "command-code": monochrome(commandCode),
};

export { AGGREGATOR_PROVIDERS, displayModelName, mediaModelName, modelIconProvider, providerLabel, vendorOf } from "./vendor.ts";
