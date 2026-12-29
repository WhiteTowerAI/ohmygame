# TapTap Developer

Connect any OhMyGame project (Web/H5, Godot, Unity, Cocos, or TapTap Maker) to the TapTap Developer Center using the official `@taptap/cli` binary.

## CLI management

- Reuses an existing compatible global `@taptap/cli` (`contract === "3"` and `>= 2026.12.26`), or installs/upgrades on demand into `~/.ohmygame/plugin-data/taptap/cli/current/` via `omg taptap prepare [--upgrade]` (checking official metadata and SHA-512 on `registry.npmjs.org` with mirror acceleration in China and automatic fallback).
- Override with an explicit local binary path via `omg plugin program taptap taptap-cli <path>` (on Windows, point to the native `.exe` or `scripts/run.js`, not a `.cmd` shim).
- Login credentials stay in TapTap's own `~/.taptap-cli/` directory and are never read or stored by the plugin.

## Review workflow

1. `omg taptap status` — check CLI version, sign-in state, and project binding.
2. `omg taptap login` → approve in browser → `omg taptap login-finish`.
3. `omg taptap apps` → `omg taptap connect --dev-id <id> --app-id <id>`.
4. `omg taptap readiness` — inspect blockers, qualifications, and package / Spark status.
5. `omg taptap precheck --schedule immediate|manual|scheduled_exact` — runs snapshot + precheck and persists an immutable short-lived submission plan in plugin data.
6. `omg taptap submit-review --plan <id> ... --yes` — `public`-gated submission that re-verifies the live draft revision and uses the plan's stable idempotency key.
7. `omg taptap review-status` — check review progress and reconcile any uncertain outcomes.
