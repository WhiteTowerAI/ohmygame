const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
app.setPath("userData", process.env.OMG_BENCH_PROFILE);
app.setName("Gallery benchmark");
app.dock?.hide();

async function exercise() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function until(ready) {
    for (let i = 0; i < 200; i++) {
      if (await ready()) return;
      await sleep(50);
    }
    throw Error("Timed out waiting for " + ready);
  }
  const buttons = () => [...document.querySelectorAll(".library-tiles button")];
  await until(() => buttons().length > 0);
  const fixture = (await (await fetch("/fixture" + location.search)).json())
    .files;
  const stats = async () => await (await fetch("/stats")).json();
  const noDecoder = location.search.includes("missing-decoder");
  if (noDecoder || location.search.includes("media-formats")) {
    const results = [];
    const digest = async (bytes) =>
      Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
    const width = (node) => node?.naturalWidth ?? node?.videoWidth ?? 0;
    for (const file of fixture) {
      const button = buttons().find((item) =>
        item.textContent.includes(file.path),
      );
      const video = file.mediaType === "video";
      if (video) await until(async () => (await stats()).video.requests > 0);
      const tileReads = video ? (await stats()).video : undefined;
      const unavailable = video && noDecoder && tileReads.tiles > 0;
      const media = () => button.querySelector("img, video");
      if (unavailable) {
        if (tileReads.bytes !== 0 || media())
          throw Error(
            "Missing decoder must leave the video tile available without downloading the movie",
          );
      } else {
        await until(() => width(media()) > 0);
      }
      const tile = media();
      const tileBytes = tile
        ? await (await fetch(tile.currentSrc || tile.src)).arrayBuffer()
        : undefined;
      if (video && tileReads.tiles > 0 && !unavailable) {
        if (
          tile.tagName !== "IMG" ||
          width(tile) > 320 ||
          tileBytes.byteLength > 256 * 1024 ||
          tileReads.bytes !== tileBytes.byteLength
        )
          throw Error("Video tile exceeded the poster budget");
      } else if (tileBytes && (await digest(tileBytes)) !== file.sha256)
        throw Error("Original tile bytes changed: " + file.path);

      button.focus();
      button.click();
      const dialog = () =>
        document.querySelector(".library-dialog " + (video ? "video" : "img"));
      await until(() => width(dialog()) > 0);
      const source = dialog();
      const original = await (
        await fetch(source.currentSrc || source.src)
      ).arrayBuffer();
      if ((await digest(original)) !== file.sha256)
        throw Error("Detail did not read original: " + file.path);
      if (video) {
        source.muted = true;
        await source.play();
        await until(() => source.currentTime > 0.1);
        source.pause();
      }
      const openedReads = video ? (await stats()).video : undefined;
      if (
        video &&
        tileReads.tiles > 0 &&
        (openedReads.bytes - tileReads.bytes !== file.size ||
          openedReads.requests - tileReads.requests !== 1)
      )
        throw Error("Opening the video should read its original once");
      results.push({
        path: file.path,
        originalBytes: original.byteLength,
        originalWidth: width(source),
        tileBytes: tileBytes?.byteLength ?? 0,
        tileWidth: width(tile),
        ...(video ? { tileReads, openedReads, played: true } : {}),
      });
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await until(() => document.activeElement === button);
    }
    window.detach();
    await until(() => snapshot().urls === 0);
    return { formats: results, unmounted: snapshot() };
  }

  const settled = async () => {
    await sleep(90);
    await until(() =>
      buttons()
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.top < 800 && r.bottom > 0;
        })
        .every((e) => e.querySelector("img")?.naturalWidth > 0),
    );
  };
  const go = async (button) => {
    button.scrollIntoView({ block: "center", behavior: "instant" });
    await settled();
  };
  await settled();
  const top = { ...snapshot(), reads: await stats() };
  const items = buttons();
  if (items.length !== fixture.length) throw Error("File count mismatch");
  for (let i = 0; i < items.length; i += 3) await go(items[i]);
  await go(items.at(-1));
  const bottom = { ...snapshot(), reads: await stats() };
  for (let i = items.length - 1; i >= 0; i -= 3) await go(items[i]);
  await go(items[0]);
  const returned = { ...snapshot(), reads: await stats() };
  const tileWidth = items[0].querySelector("img").naturalWidth;
  items[0].focus();
  items[0].click();
  await until(
    () => document.querySelector(".library-dialog img")?.naturalWidth > 0,
  );
  const originalWidth = document.querySelector(
    ".library-dialog img",
  ).naturalWidth;
  const openedFile = fixture.find((file) =>
    items[0].textContent.includes(file.path.split("/").at(-1)),
  );
  if (originalWidth !== openedFile?.width)
    throw Error("Detail failed to show original resolution");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  await until(
    () =>
      !document.querySelector(".library-dialog") &&
      document.activeElement === items[0],
  );
  const afterDialog = await stats();
  window.detach();
  await until(() => snapshot().urls === 0);
  return {
    top,
    bottom,
    returned,
    tileWidth,
    originalWidth,
    afterDialog,
    unmounted: snapshot(),
  };
}
app.whenReady().then(async () => {
  let status = 0;
  try {
    const origin = process.env.OMG_BENCH_ORIGIN;
    session.defaultSession.webRequest.onBeforeRequest((d, cb) =>
      cb({
        cancel:
          !d.url.startsWith(origin + "/") &&
          !/^(data:|blob:|about:)/.test(d.url),
      }),
    );
    const win = new BrowserWindow({
      width: 1200,
      height: 830,
      show: false,
      webPreferences: { backgroundThrottling: false },
    });
    await win.loadURL(
      origin + "/index.html?case=" + process.env.OMG_BENCH_CASE,
    );
    const result = await win.webContents.executeJavaScript(
      "(" + exercise.toString() + ")()",
    );
    writeFileSync(
      process.env.OMG_BENCH_RESULT,
      JSON.stringify({
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        ...result,
      }),
    );
  } catch (e) {
    console.error(e);
    status = 1;
  } finally {
    app.exit(status);
  }
});
