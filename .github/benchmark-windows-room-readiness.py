"""One-time verification for #1245 on a single Windows runner."""
import json
import os
import re
import subprocess
from pathlib import Path

DEV = "5cc6917f4d9a1771af4d58db0cb2a7739c849823"
PR = "a71239e8418ebb983ba18767e21c98601d4aaa7d"
TEST = Path("test/multiplayer-server.test.ts")
CLIENT = Path("packages/game-sdk/src/multiplayer-client.ts")
CASES = ("answers a command sent twice", "holds a turn that runs out")
TEMP = Path(os.environ["RUNNER_TEMP"])
SUMMARY = Path(os.environ["GITHUB_STEP_SUMMARY"])

def at(rev, file):
    return subprocess.check_output(["git", "show", f"{rev}:{file.as_posix()}"])

def summary(line):
    print(line, flush=True)
    with SUMMARY.open("a", encoding="utf-8") as stream:
        print(line, file=stream)

versions = {"before": at(PR + "^", TEST), "after": at(PR, TEST)}
assert at(DEV, TEST) == versions["after"]
assert at(DEV, CLIENT) == at("HEAD", CLIENT)
client = at(DEV, CLIENT)
needle = b'room.onMessage("snapshot", (value: unknown) => this.receiveSnapshot(value));'
assert client.count(needle) == 1
instrumented = b'import { appendFileSync } from "node:fs";\n' + client.replace(needle, b'''room.onMessage("snapshot", (value: unknown) => {
      if (isMultiplayerSnapshot(value) && value.state.phase === "lobby" &&
          value.state.players.length === 2 && this.playerId && value.state.hostPlayerId === this.playerId) {
        appendFileSync(process.env.ROOM_BENCH_MARKER!, value.deploymentId + "\\n");
        setTimeout(() => this.receiveSnapshot(value), 300);
      } else this.receiveSnapshot(value);
    });''')
totals = {key: [0, 0] for key in versions}
problems = []
summary(f"dev {DEV}, test patch {PR}, unchanged Vitest timeout, 300 ms delay on owner-ready lobby snapshots.")
summary("| Repetition | Variant | Duplicate-command case | No-host timeout case | Delayed deployments |")
summary("| ---: | --- | --- | --- | --- |")
try:
    CLIENT.write_bytes(instrumented)
    for repetition in range(1, 6):
        for variant in (("before", "after") if repetition % 2 else ("after", "before")):
            TEST.write_bytes(versions[variant])
            report = TEMP / f"room-{repetition}-{variant}.json"
            marker = report.with_suffix(".txt")
            args = ["bun", "run", "test", "--", str(TEST), "--testNamePattern", "|".join(CASES), "--reporter=json", "--outputFile", str(report)]
            run = subprocess.run(args, env={**os.environ, "ROOM_BENCH_MARKER": str(marker)}, text=True, capture_output=True, encoding="utf-8", errors="replace")
            if not report.exists():
                raise RuntimeError(f"Vitest did not produce a report: {run.stderr[-1200:]}")
            results = json.loads(report.read_text(encoding="utf-8"))
            rows = [row for suite in results["testResults"] for row in suite["assertionResults"]]
            states = []
            for index, prefix in enumerate(CASES):
                row, = (row for row in rows if row["title"].startswith(prefix))
                status = row["status"]
                states.append(status)
                if status == "passed":
                    totals[variant][index] += 1
                elif status == "failed" and variant == "before":
                    message = re.sub(r"\x1b\[[\d;]*m", "", " ".join(row["failureMessages"]))
                    if not ("lobby" in message and "playing" in message):
                        problems.append(f"{repetition} {prefix}: {message[:300]}")
                else:
                    problems.append(f"{repetition} {variant} {prefix}: {status} {row['failureMessages']}")
            seen = sorted(set(marker.read_text().splitlines())) if marker.exists() else []
            if len(seen) != 2 or (run.returncode == 0) != (states == ["passed", "passed"]):
                problems.append(f"{repetition} {variant}: return={run.returncode}, delayed={seen}")
            summary(f"| {repetition} | {variant} | {states[0]} | {states[1]} | {', '.join(seen)} |")
finally:
    subprocess.run(["git", "restore", "--", str(TEST), str(CLIENT)], check=True)
summary(f"Passes per case out of 5: {totals}.")
if problems or max(totals["before"]) >= 5 or min(totals["after"]) != 5:
    raise RuntimeError("Readiness comparison failed: " + " | ".join(problems))
