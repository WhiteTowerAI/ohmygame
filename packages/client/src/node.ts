// Finding the engine on this machine. Starting it is the CLI's job (`omg status`).
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ENDPOINT_FILE, PROTOCOL_VERSION, type Endpoint } from "@omg/protocol";
import { EngineClient } from "./index.ts";

/** `OMG_HOME`, else `~/.ohmygame-next`: the same rule as the CLI and engine. */
export function engineHome(): string {
  return process.env.OMG_HOME || path.join(os.homedir(), ".ohmygame-next");
}

/** A client for the running local engine, or an error saying how to start one. */
export async function connectLocal(options: { home?: string; cwd?: string } = {}): Promise<EngineClient> {
  const home = options.home ?? engineHome();
  let endpoint: Endpoint;
  try {
    endpoint = JSON.parse(await readFile(path.join(home, ENDPOINT_FILE), "utf8")) as Endpoint;
  } catch {
    throw new Error(`No engine is running for ${home}; start one with \`omg status\`.`);
  }
  if (endpoint.protocolVersion !== PROTOCOL_VERSION)
    throw new Error(`The engine speaks protocol ${endpoint.protocolVersion}; this client speaks ${PROTOCOL_VERSION}.`);
  const client = new EngineClient({ url: endpoint.url, token: endpoint.token, cwd: options.cwd ?? process.cwd() });
  if (!(await client.health())) throw new Error(`The engine for ${home} is not answering; restart it with \`omg stop\` then \`omg status\`.`);
  return client;
}
