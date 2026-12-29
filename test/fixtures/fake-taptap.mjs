#!/usr/bin/env node
// A stand-in for TapTap Developer's official CLI (@taptap/cli, contract 3), for the TapTap plugin's tests.
// State is persisted in FAKE_TAPTAP_STATE (signed-in, spark-bound, rev, submitted, bound-version);
// FAKE_TAPTAP_LOG records invoked commands; FAKE_TAPTAP_VERSION / FAKE_TAPTAP_CONTRACT / FAKE_TAPTAP_MODE
// simulate upgrade, contract mismatch, untrusted auth URLs, secret-bearing errors, pre-audit states, drift,
// ambiguous submit outcomes, and cancelled scheduled releases.
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const state = process.env.FAKE_TAPTAP_STATE ?? "";
const mode = process.env.FAKE_TAPTAP_MODE ?? "";
const version = process.env.FAKE_TAPTAP_VERSION ?? "2026.12.26";
const contract = process.env.FAKE_TAPTAP_CONTRACT ?? "3";
const args = process.argv.slice(2);

if (process.env.FAKE_TAPTAP_LOG) {
  // Never log device_code raw in the fixture log just to keep debugging tidy, redact only if needed.
  appendFileSync(process.env.FAKE_TAPTAP_LOG, `${args.join(" ")}\n`);
}

const statePath = (name) => path.join(state, name);
const has = (name) => Boolean(state) && existsSync(statePath(name));
const readState = (name, fallback = "") => (has(name) ? readFileSync(statePath(name), "utf8").trim() : fallback);
const writeState = (name, value = "") => {
  if (!state) return;
  mkdirSync(state, { recursive: true });
  writeFileSync(statePath(name), String(value));
};
const removeState = (name) => {
  if (!state) return;
  rmSync(statePath(name), { force: true });
};

const flag = (name) => {
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
};

const ok = (data, meta = {}) => {
  process.stdout.write(`${JSON.stringify({ ok: true, data, meta: { catalog: { source_version: "2026-12-26" }, ...meta } })}\n`);
  process.exit(0);
};

const fail = (type, message, { subtype = "", hint = "", code = 1 } = {}) => {
  process.stdout.write(`${JSON.stringify({ ok: false, error: { type, subtype, message, ...(hint ? { hint } : {}) } })}\n`);
  process.exit(code);
};

const needAuth = () => {
  if (!has("signed-in")) fail("auth", "Not logged in to TapTap Developer Center", { subtype: "unauthenticated" });
};

const DEVICE_CODE = "SECRET-DEVICE-CODE-9999";
const [cmd, sub] = args;

if (cmd === "version") {
  ok({ version, contract: /^\d+$/.test(contract) ? Number(contract) : contract });
}

if (cmd === "auth") {
  if (sub === "status") {
    const signedIn = has("signed-in");
    const userName = signedIn ? readState("signed-in", "DemoDev") : undefined;
    ok({
      hasAccessToken: signedIn,
      accessTokenExpired: mode === "expired-token",
      authenticated: signedIn && mode !== "expired-token",
      serverUrl: "https://developer.taptap.cn",
      ...(userName ? { userName, userId: userName === "OtherDev" ? "9002" : "9001" } : {}),
    });
  }
  if (sub === "login") {
    if (args.includes("--no-wait")) {
      const verificationUrl =
        mode === "bad-auth-url"
          ? "https://evil.example.com/oauth/device?code=PHISH"
          : "https://developer.taptap.cn/oauth/device?user_code=ABCD-1234";
      ok({
        device_code: DEVICE_CODE,
        verification_url: verificationUrl,
        expires_at: Math.floor(Date.now() / 1000) + 600,
        interval: 1,
      });
    }
    const dc = flag("device-code");
    if (mode === "auth-fail-leak") {
      process.stderr.write(`OAuth polling failed for device_code=${dc} Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig99\n`);
      fail("auth", `Polling failed for ${dc} with Bearer secret-token-xyz`, { subtype: "polling_failed" });
    }
    if (dc !== DEVICE_CODE) {
      fail("validation", "Invalid device code");
    }
    writeState("signed-in", process.env.FAKE_TAPTAP_USER ?? "DemoDev");
    ok({ authenticated: true });
  }
  if (sub === "logout") {
    removeState("signed-in");
    ok({ loggedOut: true });
  }
}

if (cmd === "developer" && sub === "+list") {
  needAuth();
  ok({
    developers: [
      { developer_id: "42", name: "Starlight Studio", status_label: "active" },
    ],
  });
}

if (cmd === "app") {
  if (sub === "+list") {
    needAuth();
    const kw = (flag("kw") ?? "").toLowerCase();
    const all = [
      { app_id: "10086", title: "Lantern Odyssey", review_status_label: "draft", page_url: "https://developer.taptap.cn/app/10086" },
      { app_id: "20099", title: "Sky Drifter", review_status_label: "online", page_url: "https://developer.taptap.cn/app/20099" },
    ];
    const filtered = kw ? all.filter((item) => item.title.toLowerCase().includes(kw) || item.app_id.includes(kw)) : all;
    ok({ apps: filtered, total: filtered.length });
  }

  if (sub === "+bind-project") {
    needAuth();
    const devId = flag("dev-id");
    const appId = flag("app-id");
    const packageType = flag("package-type");
    if (!devId || !appId) fail("validation", "Missing --dev-id or --app-id");
    mkdirSync(path.join(process.cwd(), ".taptap"), { recursive: true });
    writeFileSync(
      path.join(process.cwd(), ".taptap", "project.json"),
      JSON.stringify({ developer_id: devId, app_id: appId, ...(packageType ? { package_type: packageType } : {}) }, null, 2),
    );
    ok({ developer_id: devId, app_id: appId, title: appId === "10086" ? "Lantern Odyssey" : `Game ${appId}` });
  }

  if (sub === "+current-project") {
    const file = path.join(process.cwd(), ".taptap", "project.json");
    if (!existsSync(file)) fail("not_found", "No .taptap/project.json in current directory");
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    ok({
      developer_id: parsed.developer_id,
      app_id: parsed.app_id,
      title: parsed.app_id === "10086" ? "Lantern Odyssey" : `Game ${parsed.app_id}`,
    });
  }

  if (sub === "+readiness") {
    needAuth();
    const blockers = mode === "precheck-blockers" ? [{ code: "icon_missing", message: "App icon is missing" }] : [];
    ok({
      app: { title: "Lantern Odyssey", version_id: "1.0.0", status: has("submitted") ? "reviewing" : "draft" },
      blockers,
      warnings: [{ code: "short_desc", message: "Short description could be more detailed" }],
    });
  }

  if (sub === "list-packages") {
    needAuth();
    const boundVer = readState("bound-version", "0");
    ok({
      result: {
        package_slots: {
          main: {
            available: true,
            expected: { package_type: "spark", version_code: boundVer },
          },
        },
      },
    });
  }

  if (sub === "get-spark-binding-info") {
    needAuth();
    if (mode === "spark-already-bound") {
      ok({ result: { binding_status: 1, project_id: "mk-existing" } });
    }
    const bound = readState("spark-bound");
    ok({
      result: bound ? { binding_status: 1, project_id: bound } : { binding_status: 0, project_id: "" },
    });
  }

  if (sub === "+bind-spark-project") {
    needAuth();
    if (!args.includes("--yes")) fail("confirmation_required", "Pass --yes to confirm");
    const projectId = flag("project-id");
    if (!projectId) fail("validation", "Missing --project-id");
    writeState("spark-bound", projectId);
    ok({ result: { binding_status: 1, project_id: projectId } });
  }

  if (sub === "+bind-spark-version") {
    needAuth();
    const payload = JSON.parse(flag("data") ?? "{}");
    const digest = `sha256:ver-${payload.version_code}-${payload.expected?.version_code ?? "0"}`;
    if (args.includes("--dry-run")) {
      ok({ payload_digest: digest, preview: payload });
    }
    if (!args.includes("--yes")) fail("confirmation_required", "Pass --yes to confirm");
    if (flag("payload-digest") !== digest) fail("conflict", "Payload digest mismatch");
    writeState("bound-version", String(payload.version_code));
    ok({ result: { bound: true, version_code: String(payload.version_code) } });
  }

  if (sub === "prepare-review-snapshot") {
    needAuth();
    const count = Number(readState("snap-count", "0")) + 1;
    writeState("snap-count", String(count));
    const revision = mode === "drift-after-precheck" && count > 1 ? "rev-999" : readState("rev", "rev-42");
    ok({
      result: {
        version_id: "1.0.0",
        revision,
        changes: [{ field: "description", summary: "Updated description" }],
        warnings: [],
      },
    });
  }

  if (sub === "precheck-review") {
    needAuth();
    const blockers = mode === "precheck-blockers" ? [{ code: "icon_missing", message: "Store icon is missing" }] : [];
    const preaudit_status =
      mode === "preaudit-rejected"
        ? "rejected"
        : mode === "preaudit-unavailable"
          ? "unavailable"
          : "passed";
    const warnings =
      mode === "preaudit-rejected"
        ? [{ code: "preaudit", message: "Suspicious text in description" }]
        : mode === "preaudit-passed-with-warnings"
          ? [{ code: "short_desc", message: "Short description could be longer" }]
          : [];
    ok({
      result: {
        ...(mode === "missing-precheck-version" ? {} : { version_id: "1.0.0" }),
        blockers,
        warnings,
        preaudit_status,
      },
    });
  }

  if (sub === "submit-review") {
    needAuth();
    if (!args.includes("--yes")) fail("confirmation_required", "Pass --yes to submit");
    const key = flag("idempotency-key");
    if (!key) fail("validation", "Missing --idempotency-key");
    if (mode === "submit-ambiguous") {
      // Simulate server accepted the request before the socket dropped (or left draft if state file says so).
      if (has("ambiguous-remote-accepted")) writeState("submitted", key);
      fail("transport", "Connection reset after sending request", { subtype: "result_unknown" });
    }
    if (mode === "submit-rejected") {
      fail("validation", "ICP record is missing");
    }
    writeState("submitted", key);
    ok({
      result: {
        version_id: "1.0.0",
        audit_id: "audit-777",
        status: "reviewing",
      },
    });
  }

  if (sub === "list-versions") {
    needAuth();
    const list = [];
    if (mode === "schedule-cancelled") {
      list.push({
        version: "1.0.0",
        status: "rejected",
        status_label: "Rejected",
        last_event: "schedule_cancelled",
        status_reason: "Scheduled release cancelled by developer",
      });
    } else if (has("submitted")) {
      list.push({ version: "1.0.0", status: "reviewing", status_label: "In review" });
    } else {
      list.push({ version: "1.0.0", status: "draft", status_label: "Draft" });
    }
    ok({ result: { list } });
  }

  if (sub === "get-version") {
    needAuth();
    const payload = JSON.parse(flag("data") ?? "{}");
    const status =
      mode === "schedule-cancelled"
        ? "rejected"
        : mode === "version-rejected"
          ? "rejected"
          : has("submitted")
            ? "reviewing"
            : "draft";
    ok({
      result: {
        version: payload.version ?? "1.0.0",
        status,
        ...(mode === "schedule-cancelled" ? { last_event: "schedule_cancelled" } : {}),
        audit_logs: [{ at: "2026-12-29T10:00:00Z", note: "Created" }],
      },
    });
  }
}

if (cmd === "package-management" && sub === "list-spark-versions") {
  needAuth();
  ok({
    result: {
      list: [{ version_code: "102", status: "ready", created_at: 1767000000 }],
    },
  });
}

fail("unknown_command", `fake-taptap: unknown command ${args.join(" ")}`, { code: 64 });
