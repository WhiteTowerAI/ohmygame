import { createServer } from "node:http"; import { appendFileSync } from "node:fs";
createServer((q, s) => { appendFileSync(process.argv[2], `${Date.now()} ${decodeURIComponent(q.url.slice(2))}\n`); s.setHeader("access-control-allow-origin", "*"); s.end(); }).listen(47310, "127.0.0.1");
