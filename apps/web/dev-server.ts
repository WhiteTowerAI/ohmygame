// Child of scripts/dev.ts. Report readiness after Vite has actually bound the browser-safe port.
import { createServer } from "vite";

const host = "127.0.0.1";
const port = Number(process.argv[2]);
const vite = await createServer({ root: import.meta.dirname, server: { host, port, strictPort: true } });
try {
  await vite.listen();
} catch (cause) {
  await vite.close();
  throw cause;
}
if (!process.connected) await vite.close();
else {
  process.once("disconnect", () => void vite.close());
  vite.printUrls();
  process.send?.(`http://${host}:${port}`, (error) => { if (error) void vite.close(); });
}
