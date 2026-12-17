// A playtest as a video (`omg play --record`), with nothing but the playtest's own browser: Chromium's screencast
// sends the game's page as JPEG frames whenever it paints, and a second, blank page draws each on a canvas that a
// MediaRecorder encodes as WebM while the playtest runs. HTML on top of the game is in it too; sound isn't (the
// browser is muted). A recording stops growing at MAX_SECONDS or MAX_BYTES; the playtest goes on.
import { writeFile } from "node:fs/promises";
import type { Browser, CDPSession, Page } from "playwright-core";
import { withTimeout } from "./browser.ts";

const MAX_SECONDS = 60;
const MAX_BYTES = 50 * 1024 * 1024;
/** At most this many frames a second reach the encoder; a busier game skips some. */
const FRAME_RATE = 30;
const BITRATE = 4_000_000;
const FLUSH_TIMEOUT_MS = 5_000;
const FINISH_TIMEOUT_MS = 15_000;

// Runs in the blank page: `frame(jpeg)` draws one, `finish()` returns the WebM as base64. A string, as the engine
// has no DOM types.
const RECORDER = `(() => {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  document.body.append(canvas);
  const context = canvas.getContext("2d");
  const stream = canvas.captureStream(0);
  const [track] = stream.getVideoTracks();
  const type = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find((each) => MediaRecorder.isTypeSupported(each));
  if (!type) throw new Error("This browser can't record video.");
  const recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: BITRATE });
  const parts = [];
  let bytes = 0;
  let recordError = "";
  recorder.ondataavailable = (event) => {
    if (event.data.size && bytes < MAX_BYTES) {
      parts.push(event.data);
      bytes += event.data.size;
    }
  };
  recorder.onerror = (event) => {
    recordError = String((event && event.error && event.error.message) || "MediaRecorder error");
  };
  let began = 0;
  let drawing = Promise.resolve();
  let drawn = 0;
  window.__frame = (data) => {
    drawing = drawing.then(async () => {
      if (recordError) return;
      const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
      const picture = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
      context.drawImage(picture, 0, 0, canvas.width, canvas.height);
      picture.close();
      if (recorder.state === "inactive") {
        began = performance.now();
        try {
          recorder.start(1000);
        } catch (cause) {
          recordError = String((cause && cause.message) || cause);
          return;
        }
      }
      track.requestFrame();
      drawn++;
    }).catch(() => {});
    return drawing;
  };
  window.__finish = async () => {
    await drawing;
    if (recorder.state === "inactive") return { video: "", duration: 0, drawn, ...(recordError ? { error: recordError } : {}) };
    // A busy machine's encoder may have given nothing yet: ask for what it has, with the last picture again, until it
    // has given some (3 s at most), so a short playtest isn't an empty video.
    for (let tries = 0; drawn && !bytes && !recordError && recorder.state !== "inactive" && tries < 30; tries++) {
      track.requestFrame();
      try { recorder.requestData(); } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    let finishStop = () => {};
    const stopped = new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      finishStop = done;
      const timer = setTimeout(done, 5000);
      recorder.onstop = done;
      const previousError = recorder.onerror;
      recorder.onerror = (event) => {
        if (previousError) previousError(event);
        done();
      };
    });
    try {
      if (recorder.state !== "inactive") recorder.stop();
      else finishStop();
    } catch (cause) {
      recordError = String((cause && cause.message) || cause);
      finishStop();
    }
    await stopped;
    const duration = performance.now() - began;
    const blob = new Blob(parts, { type: "video/webm" });
    const buffer = new Uint8Array(await blob.arrayBuffer());
    let text = "";
    for (let at = 0; at < buffer.length; at += 0x8000) text += String.fromCharCode(...buffer.subarray(at, at + 0x8000));
    return { video: btoa(text), duration, drawn, ...(recordError ? { error: recordError } : {}) };
  };
})()`;

export interface Recording {
  /** Stops and writes the video to `file`; why there is none when it isn't written. */
  finish(file: string): Promise<{ saved: true } | { saved: false; why: string }>;
}

/** Starts recording `page`, a `width`×`height` game; the recorder page is closed by `finish` or with the browser. */
export async function record(browser: Browser, page: Page, width: number, height: number): Promise<Recording> {
  const recorder = await browser.newPage({ viewport: { width, height } });
  await recorder.evaluate(RECORDER.replace("WIDTH", String(width)).replace("HEIGHT", String(height)).replace("BITRATE", String(BITRATE)).replace("MAX_BYTES", String(MAX_BYTES)));
  // The game stays the page in front, so it isn't treated as hidden.
  await page.bringToFront();
  const session: CDPSession = await page.context().newCDPSession(page);
  const started = Date.now();
  const minGap = 1000 / FRAME_RATE;
  let last = 0;
  let frames = 0;
  let stopped = false;
  let crashed = false;
  let inFlight = false;
  let pending: string | undefined;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let sending = Promise.resolve();
  recorder.on("crash", () => {
    crashed = true;
    stopped = true;
    pending = undefined;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
  });
  const push = (data: string) => {
    last = Date.now();
    frames++;
    inFlight = true;
    sending = withTimeout(
      recorder.evaluate((encoded) => (globalThis as unknown as { __frame(data: string): Promise<void> }).__frame(encoded), data),
      FLUSH_TIMEOUT_MS,
      "encoding video frame",
    )
      .catch(() => {})
      .finally(() => {
        inFlight = false;
        if (stopped || crashed || pending === undefined) return;
        const wait = minGap - (Date.now() - last);
        if (wait <= 0) flush();
        else if (!flushTimer) flushTimer = setTimeout(flush, Math.ceil(wait));
      });
  };
  const flush = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (pending === undefined || inFlight || crashed) return;
    const data = pending;
    pending = undefined;
    push(data);
  };
  session.on("Page.screencastFrame", (frame: { data: string; sessionId: number }) => {
    void session.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => {});
    const now = Date.now();
    if (stopped || crashed || now - started > MAX_SECONDS * 1000) return;
    if (inFlight) {
      // Bound backpressure: keep only the newest frame while the current encode is in flight.
      pending = frame.data;
      return;
    }
    const wait = minGap - (now - last);
    if (wait <= 0) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      pending = undefined;
      push(frame.data);
      return;
    }
    // Keep the latest frame within the rate-limit window so a burst's final paint isn't dropped.
    pending = frame.data;
    if (!flushTimer) flushTimer = setTimeout(flush, Math.ceil(wait));
  });
  await session.send("Page.startScreencast", { format: "jpeg", quality: 85, maxWidth: width, maxHeight: height, everyNthFrame: 1 });
  return {
    async finish(file) {
      stopped = true;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      await session.send("Page.stopScreencast").catch(() => {});
      try {
        if (crashed || recorder.isClosed()) return { saved: false, why: "the recorder page crashed" };
        await withTimeout(sending, FLUSH_TIMEOUT_MS, "flushing video frame").catch(() => {});
        if (!crashed && !recorder.isClosed() && pending !== undefined) {
          const finalFrame = pending;
          pending = undefined;
          push(finalFrame);
          await withTimeout(sending, FLUSH_TIMEOUT_MS, "flushing final video frame").catch(() => {});
        }
        if (!frames) return { saved: false, why: "the game showed no frames" };
        const finished = await withTimeout(
          recorder.evaluate(() => (globalThis as unknown as { __finish(): Promise<{ video: string; duration: number; drawn: number; error?: string }> }).__finish()),
          FINISH_TIMEOUT_MS,
          "finishing recording",
        ).catch((cause: unknown) => ({ error: cause instanceof Error ? cause.message : String(cause) }));
        if (!("video" in finished)) return { saved: false, why: finished.error };
        const { video, duration, drawn, error } = finished;
        const bytes = Buffer.from(video, "base64");
        // The browser can encode nothing at all; an empty file isn't a video. The counts say where it stopped.
        if (!bytes.length) return { saved: false, why: error ? `the browser recorder failed: ${error}` : `the browser encoded none of its ${frames} frames (${drawn} drawn)` };
        await writeFile(file, withDuration(bytes, duration));
        return { saved: true };
      } finally {
        await session.detach().catch(() => {});
        await recorder.close().catch(() => {});
      }
    },
  };
}

const INFO = 0x1549a966;
const DURATION = 0x4489;

/** A WebM's element at `at`: its id (marker kept), where its content starts, and its size (undefined: unknown). */
function element(bytes: Buffer, at: number): { id: number; start: number; size: number | undefined } {
  const idLength = Math.clz32(bytes[at]!) - 23;
  let id = 0;
  for (let index = 0; index < idLength; index++) id = id * 256 + bytes[at + index]!;
  const sizeAt = at + idLength;
  const sizeLength = Math.clz32(bytes[sizeAt]!) - 23;
  let size = bytes[sizeAt]! & (0xff >> sizeLength);
  let unknown = size === 0xff >> sizeLength;
  for (let index = 1; index < sizeLength; index++) {
    size = size * 256 + bytes[sizeAt + index]!;
    unknown &&= bytes[sizeAt + index] === 0xff;
  }
  return { id, start: sizeAt + sizeLength, size: unknown ? undefined : size };
}

/**
 * MediaRecorder's WebM says nothing of how long it is, so players can't show its length or seek in it: this adds
 * the Duration to its Segment's Info. Anything not laid out as expected is left as it is.
 */
export function withDuration(webm: Buffer, ms: number): Buffer {
  try {
    const header = element(webm, 0);
    if (header.size === undefined) return webm;
    const segment = element(webm, header.start + header.size);
    // The Segment's size is unknown as MediaRecorder writes it, so growing the Info doesn't change it.
    if (segment.id !== 0x18538067 || segment.size !== undefined) return webm;
    let at = segment.start;
    while (at < webm.length) {
      const child = element(webm, at);
      if (child.size === undefined) return webm;
      if (child.id === INFO) {
        const content = webm.subarray(child.start, child.start + child.size);
        for (let inner = 0; inner < content.length; ) {
          const field = element(content, inner);
          if (field.id === DURATION || field.size === undefined) return webm;
          inner = field.start + field.size;
        }
        const duration = Buffer.alloc(11);
        duration.set([0x44, 0x89, 0x88]);
        duration.writeDoubleBE(ms, 3);
        const size = Buffer.alloc(8);
        size[0] = 0x01;
        size.writeUIntBE(content.length + duration.length, 2, 6);
        return Buffer.concat([webm.subarray(0, at + 4), size, content, duration, webm.subarray(child.start + child.size)]);
      }
      at = child.start + child.size;
    }
  } catch {
    // Not the WebM expected: as it is.
  }
  return webm;
}
