import { createInterface } from "node:readline";
import { appendFileSync, writeFileSync } from "node:fs";
if (process.argv[2]) writeFileSync(process.argv[2], String(process.pid));
// A server the daemon starts must not be able to call the daemon as the app.
if (process.env.OHMYGAME_DAEMON_TOKEN) throw new Error("The daemon access token reached an MCP server");
const toolNames = process.argv.length > 4 ? process.argv.slice(4) : ["echo"];
const input = createInterface({ input: process.stdin });
input.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result;
  if (message.method === "initialize")
    result = {
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {}, resources: {}, prompts: {} },
      serverInfo: { name: "plugin-fixture", version: "1.0.0" },
    };
  else if (message.method === "tools/list")
    result = {
      tools: toolNames.map((name) => ({
        name,
        description: "Echo a value",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          required: ["value"],
        },
      })),
    };
  else if (message.method === "tools/call") {
    if (process.argv[3]) appendFileSync(process.argv[3], JSON.stringify({ ...message.params.arguments, tool: message.params.name }) + "\n");
    result = {
      content: [{ type: "text", text: String(message.params.arguments.value) }],
    };
  } else if (message.method === "resources/list") result = { resources: [] };
  else if (message.method === "resources/templates/list")
    result = { resourceTemplates: [] };
  else if (message.method === "prompts/list") result = { prompts: [] };
  else result = {};
  process.stdout.write(
    JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n",
  );
});
