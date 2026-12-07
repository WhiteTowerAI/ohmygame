// Same as cli.ts, but status uses node:http instead of fetch (undici).
import { readFileSync } from "node:fs";
import { request } from "node:http";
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
  const body = await new Promise<string>((resolve, reject) => {
    const req = request(`${endpoint.url}/v1/call/status`, { method: "POST", headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" } }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (data += chunk));
      res.on("end", () => resolve(data));
    });
    req.on("error", reject);
    req.end("{}");
  });
  process.stdout.write(`${(JSON.parse(body) as { result: { text: string } }).result.text}\n`);
}
