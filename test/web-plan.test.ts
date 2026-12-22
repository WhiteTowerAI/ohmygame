import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { closeBrowser, launchBrowser } from "../packages/engine/src/preview/browser.ts";

// A proposed plan in chat (ohmygame.css's `.proposed-plan`) holding a code line too long for the card must stay inside
// the card: the grid column grows to the code's width unless it can shrink (minmax(0, 1fr)).
describe("proposed plan", () => {
  test("a long code line in a plan stays inside the plan card", async () => {
    const css = readFileSync(path.join(import.meta.dirname, "../apps/web/src/ohmygame.css"), "utf8");
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      return css.slice(start, css.indexOf("}", start) + 1);
    };
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage();
      await page.setContent(`<!doctype html><html><head><style>
        :root { --space-2: 8px; --space-3: 12px; --radius-lg: 8px; --radius-md: 6px; --color-border: #ccc; --color-surface-raised: #fff; --color-text: #000; --color-hairline: #ddd; --text-md: 14px; --font-mono: monospace; }
        body { margin: 0; }
        .frame { width: 400px; }
        ${rule(".proposed-plan")}
        ${rule(".markdown-content pre")}
        ${rule(".markdown-content pre code")}
      </style></head><body><div class="frame"><section class="proposed-plan" id="plan">
        <div class="markdown-content"><p>Plan step</p><pre><code>${"x".repeat(400)}</code></pre></div>
      </section></div></body></html>`);
      const { clientWidth, scrollWidth } = await page.evaluate<{ clientWidth: number; scrollWidth: number }>(`(() => {
        const plan = document.getElementById("plan");
        return { clientWidth: plan.clientWidth, scrollWidth: plan.scrollWidth };
      })()`);
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    } finally {
      await closeBrowser(browser);
    }
  });
});
