// Stub engine for the CLI runtime experiment: writes endpoint.json and a
// realistic catalog.json, then answers POST /v1/call/status.
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const home = process.argv[2] ?? path.join(import.meta.dirname, ".home");
mkdirSync(home, { recursive: true });
const token = "test-token";
const groups = ["gen", "models", "providers", "plugins", "skills", "canvas", "play", "games", "config", "jobs"];
const entries = Array.from({ length: 80 }, (_, i) => {
  const group = groups[i % groups.length]!;
  return {
    name: `${group}_${i}`,
    command: [group, `action-${i}`],
    summary: `Do the ${group} thing number ${i} with the person's configured settings`,
    risk: i % 7 === 0 ? "paid" : "read",
    input: {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 6 }, (_, j) => [`option${j}`, { type: j % 2 ? "string" : "integer", description: `Option ${j} of entry ${i}, with a sentence of description to make it realistic.` }])),
    },
  };
});
writeFileSync(path.join(home, "catalog.json"), JSON.stringify({ protocolVersion: 1, entries }));
const server = createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401).end();
    return;
  }
  request.resume();
  request.on("end", () => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, result: { text: `engine ${process.pid} up, 3 projects, 0 jobs running` } }));
  });
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  writeFileSync(path.join(home, "endpoint.json"), JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token }));
  console.log("ready");
});
