// Fish Audio for OhMyGame: text to speech in a voice (a "model" in Fish's words) of the person's own or a public one.
// The engine adds the key to requests for api.fish.audio; this code only writes the placeholder.
const API = "https://api.fish.audio";
const KEY = { authorization: "Bearer {{secret:apiKey}}" };
/** Fish answers an unknown model header with paid S2.1 Pro, so the model is always one of these. */
const MODELS = ["s3-pro", "s3-pro-free", "s2.1-pro"];
const PAGE = 50;

async function call(host, path, init = {}) {
  const response = await host.fetch(API + path, { ...init, headers: { ...KEY, ...init.headers }, signal: host.signal });
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  throw new Error(`Fish Audio HTTP ${response.status}: ${String(body?.message ?? "Request failed").slice(0, 700)}`);
}

export default [
  {
    name: "speak",
    summary: "Read text aloud in a Fish Audio voice, as an MP3 or WAV in the project",
    description: "Voices come from omg fish-audio voices: the ones on your account, or public ones with --public.",
    risk: "paid",
    scope: "project",
    positional: ["text"],
    input: {
      type: "object",
      properties: {
        text: { type: "string", minLength: 1, maxLength: 10000, description: "What to say" },
        voice: { type: "string", pattern: "^[0-9A-Za-z_-]{8,64}$", description: "A voice id from omg fish-audio voices" },
        model: { enum: MODELS, default: "s3-pro" },
        format: { enum: ["mp3", "wav"], default: "mp3" },
        speed: { type: "number", minimum: 0.5, maximum: 2, description: "1 is normal" },
      },
      required: ["text", "voice"],
    },
    async run(input, host) {
      host.progress("Generating");
      const format = input.format ?? "mp3";
      const response = await call(host, "/v1/tts", {
        method: "POST",
        headers: { "content-type": "application/json", model: input.model ?? "s3-pro" },
        body: JSON.stringify({ text: input.text, reference_id: input.voice, format, sample_rate: 44100, ...(input.speed !== undefined ? { prosody: { speed: input.speed } } : {}) }),
      });
      const file = await host.save(`speech-${Date.now()}.${format}`, await response.arrayBuffer());
      return { text: `Saved ${file}`, files: [file] };
    },
  },
  {
    name: "voices",
    summary: "List Fish Audio voices to speak with: your own, then public ones",
    risk: "read",
    input: {
      type: "object",
      properties: {
        search: { type: "string", description: "Words in the voice's name" },
        public: { type: "boolean", default: false, description: "Public voices instead of your own" },
        page: { type: "integer", minimum: 1, default: 1 },
      },
    },
    async run(input, host) {
      const own = input.public !== true;
      const page = input.page ?? 1;
      const query = new URLSearchParams({ page_size: String(PAGE), page_number: String(page), self: String(own) });
      if (input.search?.trim()) query.set("title", input.search.trim());
      const body = await (await call(host, `/model?${query}`)).json();
      const voices = (Array.isArray(body?.items) ? body.items : [])
        .filter((voice) => voice?.type === "tts" && voice.state === "trained" && !voice.dmca_taken_down && typeof voice._id === "string")
        .map((voice) => ({ id: voice._id, name: String(voice.title ?? ""), languages: Array.isArray(voice.languages) ? voice.languages : [] }));
      const more = body?.has_more === true || (body?.has_more == null && page * PAGE < (body?.total ?? 0));
      const lines = voices.map((voice) => `${voice.id}  ${voice.name}${voice.languages.length ? `  ${voice.languages.join(", ")}` : ""}`);
      if (more) lines.push(`More: omg fish-audio voices${own ? "" : " --public"}${input.search?.trim() ? ` --search ${JSON.stringify(input.search.trim())}` : ""} --page ${page + 1}`);
      else if (own && page === 1 && !voices.length) lines.push("No voices of your own: omg fish-audio voices --public lists Fish's public ones.");
      return { text: lines.join("\n") || "No voices match", data: { voices, ...(more ? { next: page + 1 } : {}) } };
    },
  },
];
