import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { init, isOhMyGameError, SAVE_MAX_BYTES, SAVE_MAX_KEYS, SCORE_SUBMITS_PER_MINUTE, type CloudConfig } from "@ohmygame/game-sdk";
import { gameTokenAudience } from "@ohmygame/game-sdk/account-protocol";
import type { AccountEnvironment } from "../game-sdk/src/account.js";
import type { CloudStorage } from "../game-sdk/src/cloud.js";
import { createMultiplayerServer, MemoryGameDataStore } from "@ohmygame/server";

/** A browser's localStorage, one per simulated browser. */
function browser(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, String(value)),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
  };
}

const ISSUER = "https://accounts.example.test";
let directory: string;
let service: ReturnType<typeof createMultiplayerServer>;
let cloud: CloudConfig;
let sign: (sub: string, name: string) => Promise<string>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const accountKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: "ES256" }] });
  sign = (sub, name) =>
    new SignJWT({ name })
      .setProtectedHeader({ alg: "ES256" })
      .setIssuer(ISSUER)
      .setAudience(gameTokenAudience("puzzle"))
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(privateKey);
  directory = await mkdtemp(path.join(tmpdir(), "ohmygame-cloud-saves-"));
  service = createMultiplayerServer({
    deployments: [],
    auth: { guestSecret: "a".repeat(32), accountIssuer: ISSUER, accountKeys },
    databasePath: path.join(directory, "rooms.sqlite"),
    host: "127.0.0.1",
    port: 0,
    allowLocalhost: true,
    logger: false,
    gameData: { store: new MemoryGameDataStore() },
  });
  await service.start();
  cloud = { serverUrl: `http://127.0.0.1:${service.port}`, gameId: "puzzle" };
});
afterAll(async () => {
  await service.stop();
  await rm(directory, { recursive: true, force: true });
});

/** The browser features game.auth uses, for a page at a published game's address. */
function page(storage: Storage): AccountEnvironment {
  return {
    fetch: () => Promise.reject(new Error("No account service in this test.")),
    storage,
    location: { href: "https://g-puzzle.play.example.test/", origin: "https://g-puzzle.play.example.test", assign() {} },
    replaceUrl() {},
    openPopup: () => null,
    opener: null,
    parent: null,
    close() {},
    listen: () => () => {},
    crypto: globalThis.crypto,
    now: () => Date.now(),
  };
}

/** A game page in one browser: a guest, or signed in when token is given. */
function open(storage: Storage, options: { token?: () => Promise<string>; serverUrl?: string } = {}) {
  return init({
    manifest: { cloud: { ...cloud, ...(options.serverUrl ? { serverUrl: options.serverUrl } : {}) } },
    allowLocalhost: true,
    storage,
    ...(options.token ? { identity: { getToken: options.token } } : {}),
  });
}

describe("cloud saves in the browser SDK", () => {
  it("keeps saves in the browser for a game without a game service", async () => {
    const storage = browser();
    const game = await init({ manifest: {}, storage });
    expect(game.storage.cloud).toBe(false);
    await game.storage.set("progress", { level: 3 });
    await game.storage.set("settings", { sound: false });
    expect(await game.storage.get("progress")).toEqual({ level: 3 });
    expect(await game.storage.keys()).toEqual(["progress", "settings"]);
    await game.storage.remove("settings");
    expect(await game.storage.get("settings")).toBeUndefined();
    // The same browser opens the game again.
    expect(await (await init({ manifest: {}, storage })).storage.get("progress")).toEqual({ level: 3 });
    expect(game.leaderboard.available).toBe(false);
    await expect(game.leaderboard.top("points")).rejects.toMatchObject({ code: "not_configured" });
    await expect(game.storage.set("bad key", 1)).rejects.toMatchObject({ code: "invalid_option" });
    await expect(game.storage.set("fn", () => {})).rejects.toMatchObject({ code: "invalid_option" });
    await expect(game.storage.set("big", "x".repeat(SAVE_MAX_BYTES))).rejects.toMatchObject({ code: "quota_exceeded" });
    await expect(init({ manifest: { cloud: { ...cloud, gameId: "../x" } }, allowLocalhost: true })).rejects.toMatchObject({ code: "not_configured" });
    await expect(init({ manifest: { cloud } })).rejects.toMatchObject({ code: "not_configured" });
  });

  it("saves offline, sends the save once the service is back, and keeps the same guest", async () => {
    const storage = browser();
    // The service cannot be reached: the save stays in the browser.
    const offline = await open(storage, { serverUrl: "http://127.0.0.1:9" });
    await offline.storage.set("progress", { level: 1 });
    expect(await offline.storage.get("progress")).toEqual({ level: 1 });
    expect(await offline.storage.keys()).toEqual(["progress"]);

    const online = await open(storage);
    await online.storage.sync();
    // Another tab of the same browser reads the copy the service now has.
    const service = (await open(browser())).storage;
    expect(await service.get("progress")).toBeUndefined();
    const guestToken = JSON.parse(storage.getItem(`ohmygame:multiplayer:guest:${cloud.serverUrl}`)!).token as string;
    const response = await fetch(`${cloud.serverUrl}/v1/games/puzzle/saves/progress`, { headers: { Authorization: `Bearer ${guestToken}` } });
    expect(await response.json()).toMatchObject({ value: { level: 1 }, version: 1 });

    // An expired guest session renews as the same guest, who still has the save.
    const key = `ohmygame:multiplayer:guest:${cloud.serverUrl}`;
    storage.setItem(key, JSON.stringify({ ...JSON.parse(storage.getItem(key)!), expiresAt: Date.now() - 1000 }));
    for (const name of Object.keys(Object.fromEntries(Array.from({ length: storage.length }, (_, index) => [storage.key(index)!, 1]))))
      if (name.startsWith("ohmygame:save:")) storage.removeItem(name);
    expect(await (await open(storage)).storage.get("progress")).toEqual({ level: 1 });
  });

  it("brings a guest's saves into the account on sign-in and follows the player to another device", async () => {
    const laptop = browser();
    const guest = await open(laptop);
    await guest.storage.set("progress", { level: 7 });
    await guest.storage.set("settings", { music: 0.5 });

    const token = () => sign("ada", "Ada");
    const signedIn = await open(laptop, { token });
    expect(await signedIn.storage.get("progress")).toEqual({ level: 7 });
    await signedIn.storage.set("progress", { level: 8 });

    const phone = await open(browser(), { token });
    expect(await phone.storage.get("progress")).toEqual({ level: 8 });
    // Only what the player read after signing in came along; the rest stays with the guest.
    expect(await phone.storage.keys()).toEqual(["progress"]);
    expect(await phone.storage.get("settings")).toBeUndefined();
    expect(await signedIn.storage.get("settings")).toEqual({ music: 0.5 });
    expect(await phone.storage.keys()).toEqual(["progress", "settings"]);

    // A save the account already has wins over the guest's.
    const other = browser();
    await (await open(other)).storage.set("progress", { level: 1 });
    expect(await (await open(other, { token })).storage.get("progress")).toEqual({ level: 8 });

    await phone.storage.remove("settings");
    expect(await signedIn.storage.get("settings")).toBeUndefined();
  });

  it("gives everything a guest kept to the OhMyGame account they sign in to, and a new guest after signing out", async () => {
    const laptop = browser();
    const guest = await open(laptop);
    await guest.storage.set("progress", { level: 7 });
    await guest.storage.set("settings", { music: 0.5 });
    await guest.leaderboard.submit("guest-points", 42);
    const guestKey = `ohmygame:multiplayer:guest:${cloud.serverUrl}`;
    expect(laptop.getItem(guestKey)).not.toBeNull();

    // OhMyGame signs the player in: a session in this browser, as game.auth keeps it.
    const signIn = async (storage: Storage) => {
      storage.setItem(`ohmygame:account:${ISSUER}`, JSON.stringify({
        accessToken: await sign("dee", "Dee"),
        expiresAt: Date.now() + 600_000,
        player: { id: "dee", name: "Dee" },
      }));
      return init({ manifest: { cloud, account: { issuer: ISSUER } }, allowLocalhost: true, storage, accountEnvironment: page(storage) });
    };
    const signedIn = await signIn(laptop);
    expect(signedIn.auth.player).toEqual({ id: "dee", name: "Dee" });
    // Every save comes along at once, not only those read after signing in, and so does the score, now public.
    expect(await signedIn.storage.keys()).toEqual(["progress", "settings"]);
    expect(laptop.getItem(guestKey)).toBeNull();
    const phone = await signIn(browser());
    expect(await phone.storage.get("settings")).toEqual({ music: 0.5 });
    expect(await phone.leaderboard.top("guest-points")).toEqual([expect.objectContaining({ playerId: "dee", name: "Dee", score: 42 })]);

    // Signed out, the laptop plays as a new guest with nothing kept.
    await signedIn.auth.signOut();
    expect(signedIn.auth.player).toBeUndefined();
    expect(await signedIn.storage.keys()).toEqual([]);
    expect(await signedIn.leaderboard.me("guest-points")).toBeUndefined();
  });

  it("leaves a guest the saves their account already had, and keeps a guest whose account token is refused", async () => {
    // The account saved level 2 on another device; on a new laptop the player reaches level 30 as a guest.
    const other = await open(browser(), { token: () => sign("eve", "Eve") });
    await other.storage.set("progress", { level: 2 });
    const laptop = browser();
    const guest = await open(laptop);
    await guest.storage.set("progress", { level: 30 });
    await guest.storage.set("settings", { music: 1 });
    const guestKey = `ohmygame:multiplayer:guest:${cloud.serverUrl}`;
    const session = async (storage: Storage, accessToken: string) => {
      storage.setItem(`ohmygame:account:${ISSUER}`, JSON.stringify({ accessToken, expiresAt: Date.now() + 600_000, player: { id: "eve", name: "Eve" } }));
      return init({ manifest: { cloud, account: { issuer: ISSUER } }, allowLocalhost: true, storage, accountEnvironment: page(storage) });
    };

    // A refused account token is not the guest's: they stay, and so does everything they kept.
    const refused = await session(laptop, "not-a-token");
    await expect(refused.storage.keys()).rejects.toMatchObject({ code: "request_failed" });
    expect(laptop.getItem(guestKey)).not.toBeNull();

    const signedIn = await session(laptop, await sign("eve", "Eve"));
    // The account keeps its own save and takes the one it lacked; the guest is not forgotten.
    expect(await signedIn.storage.get("progress")).toEqual({ level: 2 });
    expect(await signedIn.storage.get("settings")).toEqual({ music: 1 });
    expect(laptop.getItem(guestKey)).not.toBeNull();
    // Signed out, the same guest finds the level-30 save again.
    await signedIn.auth.signOut();
    expect(await signedIn.storage.get("progress")).toEqual({ level: 30 });
    expect(await signedIn.storage.keys()).toEqual(["progress"]);
  });

  it("reports the service's quota with its code", async () => {
    const game = await open(browser(), { token: () => sign("hoarder", "Hoarder") });
    for (let index = 0; index < SAVE_MAX_KEYS; index++) await game.storage.set(`slot-${index}`, index);
    const refused = await game.storage.set("one-more", 1).catch((cause: unknown) => cause);
    expect(isOhMyGameError(refused, "quota_exceeded")).toBe(true);
    // A refused save does not wait to be sent again.
    await game.storage.sync();
    expect(await game.storage.keys()).toHaveLength(SAVE_MAX_KEYS);
  });

  it("coalesces rapid writes to the same key and flushes immediately on flush()", async () => {
    const storage = browser();
    const token = () => sign("burst", "Burst");
    const realFetch = globalThis.fetch;
    let puts = 0;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (init?.method === "PUT" && String(input).includes("/saves/score")) puts++;
      return realFetch(input, init);
    });
    try {
      const game = await open(storage, { token });
      // Rapid synchronous writes coalesce into one PUT with the latest value.
      const batch = Promise.all([
        game.storage.set("score", 1),
        game.storage.set("score", 2),
        game.storage.set("score", 3),
      ]);
      expect(await game.storage.get("score")).toBe(3);
      await batch;
      expect(puts).toBe(1);
      // Follow-up writes inside the debounce window coalesce and flush on demand via flush().
      const pending = Promise.all([
        game.storage.set("score", 4),
        game.storage.set("score", 5),
      ]);
      expect(await game.storage.get("score")).toBe(5);
      await (game.storage as CloudStorage).flush();
      await pending;
      expect(puts).toBe(2);
      const other = await open(browser(), { token });
      expect(await other.storage.get("score")).toBe(5);
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves local saves on transient 429 and 5xx errors instead of deleting progress", async () => {
    const storage = browser();
    const token = () => sign("resilient", "Resilient");
    const realFetch = globalThis.fetch;
    let failStatus: number | undefined = 429;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      if (failStatus !== undefined && init?.method === "PUT" && String(input).includes("/saves/")) {
        return Promise.resolve(Response.json({ error: "busy" }, { status: failStatus }));
      }
      return realFetch(input, init);
    });
    try {
      const game = await open(storage, { token });
      await expect(game.storage.set("progress", { level: 9 })).rejects.toMatchObject({ code: "rate_limited" });
      // Local save must still be intact and dirty.
      expect(await game.storage.get("progress")).toEqual({ level: 9 });
      failStatus = 503;
      await expect(game.storage.set("progress", { level: 10 })).rejects.toMatchObject({ code: "request_failed" });
      expect(await game.storage.get("progress")).toEqual({ level: 10 });
      // Once the service recovers, sync() delivers the preserved local save.
      failStatus = undefined;
      await game.storage.sync();
      const other = await open(browser(), { token });
      expect(await other.storage.get("progress")).toEqual({ level: 10 });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps and sends saves even when localStorage is unavailable or full", async () => {
    const blocked: Storage = {
      length: 0,
      key: () => null,
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
      clear: () => {},
    };
    const token = () => sign("no-storage", "NoStorage");
    const game = await open(blocked, { token });
    const saving = game.storage.set("progress", { level: 4 });
    expect(await game.storage.get("progress")).toEqual({ level: 4 });
    await saving;
    const other = await open(browser(), { token });
    expect(await other.storage.get("progress")).toEqual({ level: 4 });
    await game.storage.remove("progress");
    expect(await other.storage.get("progress")).toBeUndefined();
  });

  it("flush() drains writes queued while another write is in flight and settles cleanly on failure", async () => {
    const storage = browser();
    const token = () => sign("flush-race", "FlushRace");
    const realFetch = globalThis.fetch;
    let inflightPuts = 0;
    let firstStarted!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let failPuts = 0;
    let failFirstStarted!: () => void;
    const failFirstInFlight = new Promise<void>((resolve) => {
      failFirstStarted = resolve;
    });
    let releaseFailFirst!: () => void;
    const failFirstGate = new Promise<void>((resolve) => {
      releaseFailFirst = resolve;
    });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "PUT" && url.includes("/saves/inflight")) {
        const call = ++inflightPuts;
        if (call === 1) {
          firstStarted();
          await firstGate;
        }
      }
      if (init?.method === "PUT" && url.includes("/saves/failing")) {
        const call = ++failPuts;
        if (call === 1) {
          failFirstStarted();
          await failFirstGate;
        } else {
          return Response.json({ error: "boom" }, { status: 500 });
        }
      }
      return realFetch(input, init);
    });
    try {
      const game = await open(storage, { token });
      const first = game.storage.set("inflight", 1);
      await firstInFlight;
      const second = game.storage.set("inflight", 2);
      const flushing = (game.storage as CloudStorage).flush();
      releaseFirst();
      await flushing;
      expect(inflightPuts).toBe(2);
      await Promise.all([first, second]);
      const other = await open(browser(), { token });
      expect(await other.storage.get("inflight")).toBe(2);

      // A failing queued write must not cause flush() to loop forever.
      const okFirst = game.storage.set("failing", 1);
      await failFirstInFlight;
      const badSecond = game.storage.set("failing", 2);
      const badOutcome = badSecond.catch((cause: unknown) => cause);
      const flushingFail = (game.storage as CloudStorage).flush();
      releaseFailFirst();
      await flushingFail;
      await okFirst;
      expect(failPuts).toBe(2);
      expect(await badOutcome).toMatchObject({ code: "request_failed" });
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a newer local save intact when an in-flight DELETE or GET finishes", async () => {
    const storage = browser();
    const token = () => sign("delete-get-race", "DeleteGetRace");
    const realFetch = globalThis.fetch;

    let deleteStarted!: () => void;
    const deleteInFlight = new Promise<void>((resolve) => {
      deleteStarted = resolve;
    });
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let offlineAfterDelete = false;

    const getGates = new Map<string, { started: () => void; gate: Promise<void>; offline?: boolean }>();
    const gateGet = (slot: string, offline = false) => {
      let started!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      getGates.set(slot, { started, gate, offline });
      return { inFlight, release };
    };
    const slotGet = gateGet("slot-get");
    const slotSettled = gateGet("slot-settled");
    const slotRemoved = gateGet("slot-removed");
    const slotOffline = gateGet("slot-offline", true);

    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (init?.method === "DELETE" && url.includes("/saves/slot-del")) {
        deleteStarted();
        await deleteGate;
      } else if (offlineAfterDelete && init?.method === "PUT" && url.includes("/saves/slot-del")) {
        throw new TypeError("offline");
      } else if (!init?.method || init.method === "GET") {
        for (const [slot, entry] of getGates) {
          if (url.includes(`/saves/${slot}`)) {
            getGates.delete(slot);
            if (entry.offline) {
              entry.started();
              await entry.gate;
              throw new TypeError("offline");
            }
            const response = await realFetch(input, init);
            entry.started();
            await entry.gate;
            return response;
          }
        }
      }
      return realFetch(input, init);
    });

    try {
      const game = await open(storage, { token });
      await game.storage.set("slot-del", { level: 0 });

      // Start DELETE, write a newer value while DELETE is in flight, then go offline for the queued PUT.
      const removing = game.storage.remove("slot-del");
      await deleteInFlight;
      const writing = game.storage.set("slot-del", { level: 1 });
      offlineAfterDelete = true;
      releaseDelete();
      await Promise.all([removing, writing]);

      // The newer save must still live in localStorage and sync once back online.
      expect(await game.storage.get("slot-del")).toEqual({ level: 1 });
      offlineAfterDelete = false;
      await game.storage.sync();
      const other = await open(browser(), { token });
      expect(await other.storage.get("slot-del")).toEqual({ level: 1 });

      // Stale GET finishing after a concurrent local write must not overwrite or wipe the dirty save.
      const reading = game.storage.get("slot-get");
      await slotGet.inFlight;
      const concurrentWrite = game.storage.set("slot-get", { level: 5 });
      slotGet.release();
      expect(await reading).toEqual({ level: 5 });
      await concurrentWrite;
      expect(await other.storage.get("slot-get")).toEqual({ level: 5 });

      // Stale 200 GET finishing AFTER a concurrent set() has already settled (pending & dirty cleared) must still lose via writeSeq.
      await other.storage.set("slot-settled", { level: 1 });
      const readingSettled = game.storage.get("slot-settled");
      await slotSettled.inFlight;
      await game.storage.set("slot-settled", { level: 9 });
      slotSettled.release();
      expect(await readingSettled).toEqual({ level: 9 });
      expect(await game.storage.get("slot-settled")).toEqual({ level: 9 });

      // Stale 200 GET finishing AFTER a concurrent remove() has already settled must not resurrect the deleted save.
      await other.storage.set("slot-removed", { level: 3 });
      const readingRemoved = game.storage.get("slot-removed");
      await slotRemoved.inFlight;
      await game.storage.remove("slot-removed");
      slotRemoved.release();
      expect(await readingRemoved).toBeUndefined();
      expect(await game.storage.get("slot-removed")).toBeUndefined();

      // Offline GET failing after a concurrent local write must return the newer write, not the stale pre-flight cache.
      await game.storage.set("slot-offline", { level: 2 });
      const readingOffline = game.storage.get("slot-offline");
      await slotOffline.inFlight;
      const newerOffline = game.storage.set("slot-offline", { level: 7 });
      slotOffline.release();
      expect(await readingOffline).toEqual({ level: 7 });
      await newerOffline;
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects dot-segment keys, preserves saves on offline token refresh, prunes remote deletions, and shares guest identity across trailing slash", async () => {
    const storage = browser();
    const game = await open(storage, { token: () => sign("hardened", "Hardened") });
    await expect(game.storage.set(".", 1)).rejects.toMatchObject({ code: "invalid_option" });
    await expect(game.storage.set("..", 1)).rejects.toMatchObject({ code: "invalid_option" });
    await expect(game.leaderboard.me(".")).rejects.toMatchObject({ code: "invalid_option" });
    await expect(game.leaderboard.me("..")).rejects.toMatchObject({ code: "invalid_option" });

    // Remotely deleted keys disappear from keys() instead of lingering as ghost keys.
    await game.storage.set("ephemeral", { step: 1 });
    expect(await game.storage.keys()).toContain("ephemeral");
    const otherDevice = await open(browser(), { token: () => sign("hardened", "Hardened") });
    await otherDevice.storage.remove("ephemeral");
    expect(await game.storage.keys()).not.toContain("ephemeral");

    // Trailing slash difference between cloud.serverUrl and multiplayer.serverUrl shares one guest.
    const guestStore = browser();
    const withSlash = await open(guestStore, { serverUrl: `${cloud.serverUrl}/` });
    await withSlash.storage.set("shared", { ok: true });
    const withoutSlash = await open(guestStore, { serverUrl: cloud.serverUrl });
    expect(await withoutSlash.storage.get("shared")).toEqual({ ok: true });
    expect(guestStore.getItem(`ohmygame:multiplayer:guest:${cloud.serverUrl}`)).not.toBeNull();
    expect(guestStore.getItem(`ohmygame:multiplayer:guest:${cloud.serverUrl}/`)).toBeNull();

    // Offline account token renewal throws offline (not request_failed) and preserves local dirty saves.
    const accountStore = browser();
    accountStore.setItem(
      `ohmygame:account:${ISSUER}`,
      JSON.stringify({
        accessToken: await sign("offline-acct", "Offline"),
        refreshToken: "refresh-1",
        expiresAt: Date.now() - 1_000,
        player: { id: "offline-acct", name: "Offline" },
      }),
    );
    const offlineAccount = await init({
      manifest: { cloud, account: { issuer: ISSUER } },
      allowLocalhost: true,
      storage: accountStore,
      accountEnvironment: {
        ...page(accountStore),
        fetch: () => Promise.reject(new TypeError("network down")),
      },
    });
    await offlineAccount.storage.set("progress", { level: 42 });
    expect(await offlineAccount.storage.get("progress")).toEqual({ level: 42 });
  });
});

describe("leaderboards in the browser SDK", () => {
  it("ranks signed-in players, keeps a guest's score private and reports limits", async () => {
    const ada = await open(browser(), { token: () => sign("lb-ada", "Ada") });
    const bo = await open(browser(), { token: () => sign("lb-bo", "Bo") });
    const guest = await open(browser());
    expect(ada.leaderboard.available).toBe(true);
    expect(await ada.leaderboard.me("points")).toBeUndefined();
    expect(await ada.leaderboard.submit("points", 300)).toMatchObject({ score: 300, rank: 1, public: true, improved: true });
    expect(await bo.leaderboard.submit("points", 200)).toMatchObject({ rank: 2 });
    expect(await ada.leaderboard.submit("points", 100)).toMatchObject({ score: 300, improved: false });
    expect(await guest.leaderboard.submit("points", 250)).toMatchObject({ rank: 2, public: false });
    expect((await guest.leaderboard.top("points")).map(({ playerId, name, score }) => ({ playerId, name, score }))).toEqual([
      { playerId: "lb-ada", name: "Ada", score: 300 },
      { playerId: "lb-bo", name: "Bo", score: 200 },
    ]);
    expect(await bo.leaderboard.top("points", { limit: 1, offset: 1 })).toEqual([expect.objectContaining({ rank: 2, name: "Bo" })]);
    expect(await guest.leaderboard.me("points")).toMatchObject({ score: 250, rank: 2, public: false });

    expect(await ada.leaderboard.submit("time", 42.5, { order: "asc" })).toMatchObject({ score: 42.5 });
    // Later scores take the board's order; naming the other one is refused.
    expect(await ada.leaderboard.submit("time", 40)).toMatchObject({ score: 40, improved: true });
    await expect(ada.leaderboard.submit("time", 30, { order: "desc" })).rejects.toMatchObject({ code: "conflict" });
    await expect(ada.leaderboard.submit("time", Number.NaN)).rejects.toMatchObject({ code: "invalid_option" });
    await expect(ada.leaderboard.top("time", { limit: 1000 })).rejects.toMatchObject({ code: "invalid_option" });

    const eager = await open(browser(), { token: () => sign("lb-eager", "Eager") });
    for (let index = 0; index < SCORE_SUBMITS_PER_MINUTE; index++) await eager.leaderboard.submit("points", index);
    await expect(eager.leaderboard.submit("points", 1)).rejects.toMatchObject({ code: "rate_limited" });
  });
});
