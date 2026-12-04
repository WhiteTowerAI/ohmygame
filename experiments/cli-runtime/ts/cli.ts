// TS client: version, help (catalog.json), status (HTTP via fetch).
import { readFileSync } from "node:fs";
import path from "node:path";

const home = process.env.OMG_HOME!;
const command = process.argv[2];
if (command === "version") {
  process.stdout.write("omg 0.0.0\n");
} else if (command === "help") {
  const catalog = JSON.parse(readFileSync(path.join(home, "catalog.json"), "utf8")) as { entries: { command: string[]; summary: string }[] };
  const lines = catalog.entries.map((entry) => `  ${entry.command.join(" ").padEnd(24)} ${entry.summary}`).sort();
  process.stdout.write(`Usage: omg <command>\n\n${lines.join("\n")}\n`);
} else if (command === "status") {
  const endpoint = JSON.parse(readFileSync(path.join(home, "endpoint.json"), "utf8")) as { url: string; token: string };
  const response = await fetch(`${endpoint.url}/v1/call/status`, { method: "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" }, body: "{}" });
  const body = (await response.json()) as { result: { text: string } };
  process.stdout.write(`${body.result.text}\n`);
}
