// ElevenLabs for OhMyGame Next: each entry is an `omg elevenlabs …` command and an agent tool.
// The engine adds the key to requests for api.elevenlabs.io; this code only writes the placeholder.
const API = "https://api.elevenlabs.io";
const KEY = { "xi-api-key": "{{secret:apiKey}}" };
const MP3 = "output_format=mp3_44100_128";

async function call(host, path, init = {}) {
  const response = await host.fetch(API + path, { ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  const detail = body?.detail?.message ?? body?.detail ?? body?.message ?? "Request failed";
  throw new Error(`ElevenLabs HTTP ${response.status}: ${String(detail).slice(0, 700)}`);
}

/** Posts JSON, saves the MP3 that comes back in the project, and says where. */
async function generate(host, path, body, name) {
  host.progress("Generating");
  const response = await call(host, `${path}?${MP3}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const file = await host.save(`${name}-${Date.now()}.mp3`, await response.arrayBuffer());
  return { text: `Saved ${file}`, files: [file] };
}

const text = (description, maxLength) => ({ type: "string", minLength: 1, maxLength, description });
const object = (properties, required) => ({ type: "object", properties, required });
const SPEAK_MODELS = {
  eleven_flash_v2_5: { maxText: 40_000 },
  eleven_v4: { maxText: 10_000 },
};

export default [
  {
    name: "speak",
    summary: "Read text aloud in an ElevenLabs voice, as an MP3 in the project",
    risk: "paid",
    scope: "project",
    positional: ["text"],
    input: {
      ...object(
        {
          text: text("What to say", SPEAK_MODELS.eleven_flash_v2_5.maxText),
          voice: { type: "string", minLength: 1, description: "A voice id from omg elevenlabs voices" },
          model: { enum: Object.keys(SPEAK_MODELS), default: "eleven_flash_v2_5", description: "v4 reads up to 10,000 characters, Flash 40,000" },
          language: { type: "string", pattern: "^[a-z]{2,3}$", description: "ISO 639 code, e.g. en" },
          speed: { type: "number", minimum: 0.7, maximum: 1.2, description: "Flash only" },
        },
        ["text", "voice"],
      ),
      allOf: Object.entries(SPEAK_MODELS).map(([id, spec]) => ({
        if: { properties: { model: { const: id } }, required: ["model"] },
        // oxlint-disable-next-line unicorn/no-thenable
        then: { properties: { text: { maxLength: spec.maxText } } },
      })),
    },
    run: (input, host) => {
      const maxText = SPEAK_MODELS[input.model]?.maxText ?? SPEAK_MODELS.eleven_flash_v2_5.maxText;
      if (input.text.length > maxText) throw new Error("Eleven v4 reads at most 10,000 characters; use eleven_flash_v2_5");
      return generate(host, `/v1/text-to-speech/${encodeURIComponent(input.voice)}`, {
        text: input.text,
        model_id: input.model,
        ...(input.language ? { language_code: input.language } : {}),
        ...(input.speed !== undefined && input.model === "eleven_flash_v2_5" ? { voice_settings: { speed: input.speed } } : {}),
      }, "speech");
    },
  },
  {
    name: "sound",
    summary: "Make a sound effect from a description, as an MP3 in the project",
    risk: "paid",
    scope: "project",
    provides: "audio",
    positional: ["prompt"],
    input: object(
      {
        prompt: text("The sound, e.g. a coin pickup chime"),
        seconds: { type: "number", minimum: 0.5, maximum: 30 },
        loop: { type: "boolean", description: "Make it loop seamlessly" },
        model: { enum: ["eleven_text_to_sound_v3", "eleven_text_to_sound_v2"], default: "eleven_text_to_sound_v3" },
      },
      ["prompt"],
    ),
    run: (input, host) =>
      generate(host, "/v1/sound-generation", {
        text: input.prompt,
        model_id: input.model,
        ...(input.seconds !== undefined ? { duration_seconds: input.seconds } : {}),
        ...(input.loop !== undefined ? { loop: input.loop } : {}),
      }, "sound"),
  },
  {
    name: "music",
    summary: "Compose music from a description, as an MP3 in the project",
    risk: "paid",
    scope: "project",
    provides: "audio",
    positional: ["prompt"],
    input: object(
      {
        prompt: text("The music, e.g. calm 8-bit village theme", 4100),
        seconds: { type: "number", minimum: 3, maximum: 600 },
        instrumental: { type: "boolean" },
        model: { enum: ["music_v2_5", "music_v1"], default: "music_v2_5" },
      },
      ["prompt"],
    ),
    run: (input, host) =>
      generate(host, "/v1/music", {
        prompt: input.prompt,
        model_id: input.model,
        ...(input.seconds !== undefined ? { music_length_ms: Math.round(input.seconds * 1000) } : {}),
        ...(input.instrumental !== undefined ? { force_instrumental: input.instrumental } : {}),
      }, "music"),
  },
  {
    name: "transcribe",
    summary: "Write down what is said in an audio file of the project",
    risk: "paid",
    scope: "project",
    positional: ["file"],
    input: object({ file: text("The audio file, relative to the project"), language: { type: "string", pattern: "^[a-z]{2,3}$" } }, ["file"]),
    run: async (input, host) => {
      const form = new FormData();
      form.append("model_id", "scribe_v2");
      form.append("file", new Blob([await host.read(input.file)]), input.file.split("/").pop());
      if (input.language) form.append("language_code", input.language);
      const body = await (await call(host, "/v1/speech-to-text", { method: "POST", body: form })).json();
      return { text: body.text, data: { text: body.text, language: body.language_code } };
    },
  },
  {
    name: "voices",
    summary: "List ElevenLabs voices to speak with",
    risk: "read",
    input: object({ search: { type: "string" }, page: { type: "string", description: "The next page's token from an earlier list" } }),
    run: async (input, host) => {
      const query = new URLSearchParams({ page_size: "100", include_total_count: "false" });
      if (input.search?.trim()) query.set("search", input.search.trim());
      if (input.page) query.set("next_page_token", input.page);
      const body = await (await call(host, `/v2/voices?${query}`)).json();
      const voices = (body.voices ?? []).map((voice) => ({ id: voice.voice_id, name: voice.name, labels: voice.labels ?? {} }));
      const lines = voices.map((voice) => `${voice.id}  ${voice.name}  ${Object.values(voice.labels).join(", ")}`);
      if (body.has_more) lines.push(`More: omg elevenlabs voices --page ${body.next_page_token}`);
      return { text: lines.join("\n") || "No voices match", data: { voices, ...(body.has_more ? { next: body.next_page_token } : {}) } };
    },
  },
];
