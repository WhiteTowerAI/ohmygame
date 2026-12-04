# OhMyGame Next

An experiment in rebuilding OhMyGame around its engine. The engine holds
projects, models, generation, plugins, playtesting, the account and
publishing behind one self-describing command catalog. The `omg` CLI, a web
UI served by the engine, a thin desktop shell, an MCP adapter and anyone's own
client are equal frontends of it, and agents such as Claude Code and Codex use
it the same way people do.

Nothing here is stable. See [the plan](docs/plan.zh-CN.md) (Chinese) and
[decisions](docs/decisions.md).

## Try it

Needs Node 22.18+, Bun and Rust.

```sh
bun install
bun run omg status            # builds the CLI, starts the engine, shows it
OMG_TEST_ENTRIES=1 bun run omg test echo hi --times 2
bun run omg --help
bun run check                 # typecheck, lint, Rust and TS tests
bun run bench                 # H3 speed targets
```

To borrow the old app's generation, models and projects until Next has its
own, point it at an OhMyGame checkout (its dependencies installed):

```sh
bun run omg config set legacy.root ~/Git/ohmygame
cd some/game && bun run omg init && bun run omg gen image "a pixel spaceship"
```

The engine keeps its state in `~/.ohmygame-next` (or `OMG_HOME`) and stops
after 30 idle minutes; `omg stop` stops it now.

## Layout

| Path | What |
| --- | --- |
| `packages/protocol` | Types and constants shared by every frontend |
| `packages/engine` | The engine: catalog, jobs, events, HTTP server |
| `packages/client` | TypeScript client for web UI, MCP adapter and scripts |
| `crates/omg` | The `omg` CLI, generated from the catalog |
| `experiments/` | One folder per hypothesis, with its result |
| `docs/` | Plan, decisions, research |

## The protocol

Plain HTTP and JSON on 127.0.0.1, with a bearer token from
`<home>/run/endpoint.json` (readable only by you).

| Request | Answer |
| --- | --- |
| `GET /v1/health` | No token needed |
| `GET /v1/catalog` | Every entry: command, risk, input schema |
| `POST /v1/call/<entry>?wait=<ms>&yes=1` | A result, a running job, a preview to confirm, or an error |
| `GET /v1/jobs/<id>?wait=<ms>` | The job, once done or when the wait ends |
| `POST /v1/jobs/<id>/cancel` | Cancels it |
| `GET /v1/events?since=<id>` | Server-sent events |

`omg` exits 0 ok, 1 failed, 2 usage, 3 unavailable, 4 sign-in needed,
5 still running (prints the job), 6 outcome unknown, 7 needs `--yes`.
