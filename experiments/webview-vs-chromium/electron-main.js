// The B probe: Next's page in an Electron window, the game as Next's page shows it in a browser (a frame). When the
// file BUSY appears, the page gets busy as when a reply streams in: 40 ms of work every 150 ms.
const { app, BrowserWindow } = require("electron");
const { existsSync } = require("node:fs");
app.whenReady().then(() => {
  const window = new BrowserWindow({ width: 1280, height: 820, titleBarStyle: "hiddenInset" });
  window.loadURL(process.env.OMG_URL);
  const timer = setInterval(() => {
    if (!existsSync(process.env.BUSY)) return;
    clearInterval(timer);
    window.webContents.executeJavaScript("fetch('http://127.0.0.1:47310/?busy-on'); (()=>{let l=performance.now(),w=0,n=0;const f=()=>{const t=performance.now();w=Math.max(w,t-l);l=t;n++;requestAnimationFrame(f)};requestAnimationFrame(f);setInterval(()=>{fetch('http://127.0.0.1:47310/?ui '+n+' worst '+Math.round(w)+' frames '+document.querySelectorAll('iframe').length+' busyruns '+window.__b);n=0;w=0},1000)})(); window.__b=0; setInterval(() => { window.__b++; const t = performance.now(); while (performance.now() - t < 40) {} }, 150)").catch((e) => require('node:fs').writeFileSync(process.env.BUSY + '.error', String(e)));
  }, 200);
});
app.on("window-all-closed", () => app.quit());
