import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderVideos } from "../src/daemon/provider-videos.js";

describe("ProviderVideos", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each([false, true])("gates built-in MiniMax catalog and submission on committed cutover: %s", async (committed) => {
    const request = vi.fn<typeof fetch>();
    const videos = new ProviderVideos(async () => runtime(false), request, undefined, undefined, { minimaxApiKey: () => "retained-key", minimaxSettingsMigrated: committed });
    const catalog = await videos.catalog();
    expect(catalog.models.some(model => model.provider === "minimax-video-global")).toBe(!committed);
    if (committed) await expect(videos.generate({ prompt: "Do not resubmit", model: { provider: "minimax-video-global", id: "MiniMax-H3" }, duration: 6, resolution: "720p", aspectRatio: "16:9" })).rejects.toMatchObject({ statusCode: 409 });
    expect(request).not.toHaveBeenCalled();
  });

  it("does not fall back to retained keys when the migrated plugin is unavailable", async () => {
    const request = vi.fn<typeof fetch>();
    const videos = new ProviderVideos(async () => runtime(false), request, undefined, undefined, { minimaxApiKey: () => "retained-key", minimaxSettingsMigrated: true });
    await expect(videos.catalog()).resolves.toEqual({ models: [], providers: [] });
    await expect(videos.generate({ prompt: "No fallback", model: { provider: "plugin.ohmygame.minimax.global", id: "MiniMax-H3" }, duration: 6, resolution: "720p", aspectRatio: "16:9" })).rejects.toMatchObject({ statusCode: 503 });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([false, true])("gates both Seedance regions without fallback after cutover: %s", async (committed) => {
    const request = vi.fn<typeof fetch>();
    const videos = new ProviderVideos(async () => runtime(false), request, () => "retained", undefined, { seedanceSettingsMigrated: committed });
    const catalog = await videos.catalog();
    for (const provider of ["volcengine-ark", "byteplus-modelark"]) {
      expect(catalog.models.some(model => model.provider === provider)).toBe(!committed);
      if (committed) await expect(videos.generate({ prompt: "Do not replay", model: { provider, id: "any-old-model" } })).rejects.toMatchObject({ statusCode: 409 });
    }
    if (committed) {
      expect(catalog).toEqual({ models: [], providers: [] });
      await expect(videos.generate({ prompt: "No fallback", model: { provider: "plugin.ohmygame.seedance.ark", id: "doubao-seedance-2-5-260628" } })).rejects.toMatchObject({ statusCode: 503 });
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("creates, polls, and downloads an OpenRouter video", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ data: [videoModel()] }))
      .mockResolvedValueOnce(Response.json({ id: "video-job", status: "pending", polling_url: "https://openrouter.ai/api/v1/videos/video-job" }))
      .mockResolvedValueOnce(Response.json({ status: "completed", unsigned_urls: ["https://files.example/video.mp4"] }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const videos = new ProviderVideos(async () => runtime(), request);

    await expect(videos.generate({
      prompt: "A cinematic game trailer",
      model: { provider: "openrouter", id: "bytedance/seedance-2.0-mini" },
      duration: 5,
      resolution: "720p",
      aspectRatio: "16:9",
    })).resolves.toEqual({ bytes: Buffer.from([1, 2, 3]), mediaType: "video/mp4", requestId: "video-job" });

    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "https://openrouter.ai/api/v1/videos/models",
      "https://openrouter.ai/api/v1/videos",
      "https://openrouter.ai/api/v1/videos/video-job",
      "https://files.example/video.mp4",
    ]);
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
      model: "bytedance/seedance-2.0-mini",
      prompt: "A cinematic game trailer",
      duration: 5,
      resolution: "720p",
      aspect_ratio: "16:9",
    });
  });

  it("keeps an accepted OpenRouter video through status checks that fail in passing", async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    // Two failures, a good answer, then two more: only failures in a row count.
    const request = acceptedVideo()
      .mockResolvedValueOnce(Response.json({ error: { message: "Slow down" } }, { status: 429 }))
      .mockResolvedValueOnce(new Response("Bad gateway", { status: 502 }))
      .mockResolvedValueOnce(Response.json({ status: "in_progress" }))
      .mockRejectedValueOnce(new DOMException("The operation timed out", "TimeoutError"))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(Response.json({ status: "completed", unsigned_urls: ["https://files.example/video.mp4"] }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
    const video = new ProviderVideos(async () => runtime(), request).generate(videoInput());
    const settled = expect(video).resolves.toMatchObject({ requestId: "video-job", bytes: Buffer.from([1, 2, 3]) });
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;

    expect(request).toHaveBeenCalledTimes(9);
    // Each status check has a limit of its own, whether or not the caller can cancel.
    expect(timeout.mock.calls.filter(([milliseconds]) => milliseconds === 60_000)).toHaveLength(6);
    expect(request.mock.calls[2]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ["bad gateway", () => new Response("Bad gateway", { status: 502 })],
    ["null status", () => Response.json(null)],
    ["array status", () => Response.json([])],
    ["interrupted status body", () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("terminated")); },
    }))],
  ])("stops after three consecutive status failures: %s", async (_name, answer) => {
    vi.useFakeTimers();
    const request = acceptedVideo().mockImplementation(async () => answer());
    const video = new ProviderVideos(async () => runtime(), request).generate(videoInput());
    const settled = video.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(await settled).toMatchObject({ statusCode: 502 });

    expect(request).toHaveBeenCalledTimes(5);
  });

  it.each([
    ["rejected credentials", () => Response.json(null, { status: 401 }), 503],
    ["forbidden credentials", () => Response.json(false, { status: 403 }), 503],
    ["a missing job", () => Response.json({ error: { message: "No such video" } }, { status: 404 }), 400],
  ])("does not repeat an OpenRouter status check after %s", async (_name, answer, statusCode) => {
    const request = acceptedVideo().mockImplementation(async () => answer());

    await expect(new ProviderVideos(async () => runtime(), request).generate(videoInput())).rejects.toMatchObject({ statusCode });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each(["before headers", "during the response body"])("stops immediately when cancelled %s", async (phase) => {
    const controller = new AbortController();
    const stopped = new Error("Stopped");
    const request = acceptedVideo().mockImplementation(async () => {
      if (phase === "before headers") {
        controller.abort(stopped);
        throw stopped;
      }
      return new Response(new ReadableStream({
        pull(stream) { controller.abort(stopped); stream.error(stopped); },
      }), { status: 401 });
    });

    await expect(new ProviderVideos(async () => runtime(), request).generate(videoInput(), controller.signal)).rejects.toBe(stopped);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("lists OpenRouter models only when its credential is configured", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [videoModel()] }));
    const configured = new ProviderVideos(async () => runtime(), request);
    const unavailable = new ProviderVideos(async () => runtime(false), request);

    await expect((await configured.catalog()).models).toEqual([expect.objectContaining({ id: "bytedance/seedance-2.0-mini" })]);
    await expect((await unavailable.catalog()).models).toEqual([]);
  });

  it("lists configured official providers even when OpenRouter is unavailable", async () => {
    const keys = (providerId: string) => providerId === "volcengine-ark" ? "volc-key" : undefined;
    const videos = new ProviderVideos(async () => { throw new Error("Pi unavailable"); }, vi.fn<typeof fetch>(), keys);

    await expect(videos.catalog()).resolves.toEqual({
      models: expect.arrayContaining([
        expect.objectContaining({ provider: "volcengine-ark", id: "doubao-seedance-2-5-260628", imageReferenceMode: "reference", referenceModes: ["reference", "frame"], frameAspectRatios: ["adaptive"] }),
        expect.objectContaining({ provider: "volcengine-ark", id: "doubao-seedance-2-0-260128" }),
      ]),
      providers: [{ provider: "volcengine-ark", providerName: "Volcengine Ark", state: "ready" }],
    });
  });

  it("dispatches an official model without loading the OpenRouter runtime", async () => {
    const runtimeFactory = vi.fn(async () => runtime());
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ id: "official-job" }))
      .mockResolvedValueOnce(Response.json({ status: "succeeded", content: { video_url: "https://files.example/official.mp4" } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([7]), { status: 200 }));
    const videos = new ProviderVideos(runtimeFactory, request, () => "volc-key");

    await expect(videos.generate({
      prompt: "A clockwork garden",
      model: { provider: "volcengine-ark", id: "doubao-seedance-2-0-260128" },
      duration: 5,
      resolution: "720p",
      aspectRatio: "16:9",
    })).resolves.toMatchObject({ requestId: "official-job", bytes: Buffer.from([7]) });
    expect(runtimeFactory).not.toHaveBeenCalled();
  });
});

function videoInput() {
  return { prompt: "A cinematic game trailer", model: { provider: "openrouter", id: "bytedance/seedance-2.0-mini" }, duration: 5, resolution: "720p", aspectRatio: "16:9" } as const;
}

/** The model list and an accepted job; what follows answers the status checks. */
function acceptedVideo() {
  return vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ data: [videoModel()] }))
    .mockResolvedValueOnce(Response.json({ id: "video-job", status: "pending", polling_url: "https://openrouter.ai/api/v1/videos/video-job" }));
}

function videoModel() {
  return {
    id: "bytedance/seedance-2.0-mini",
    name: "ByteDance: Seedance 2.0 Mini",
    description: "Text-to-video generation",
    supported_resolutions: ["480p", "720p"],
    supported_aspect_ratios: ["16:9", "9:16"],
    supported_durations: [4, 5, 6],
    supported_frame_images: ["first_frame"],
  };
}

function runtime(configured = true): ModelRuntime {
  return {
    getProvider: (id: string) => id === "openrouter" ? { id, name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" } : undefined,
    hasConfiguredAuth: (id: string) => id === "openrouter" && configured,
    getAuth: async () => configured ? { auth: { apiKey: "sk-or" }, source: "test" } : undefined,
  } as unknown as ModelRuntime;
}
