// Pure helpers for injecting OhMyGame's design tokens and live-theme bootstrap into sandboxed plugin iframes.

export const PLUGIN_HOST_TOKENS = [
  "--color-app",
  "--color-stage",
  "--color-surface",
  "--color-surface-raised",
  "--color-float",
  "--color-fill",
  "--color-hover",
  "--color-selected",
  "--color-border",
  "--color-border-strong",
  "--color-hairline",
  "--color-segment",
  "--color-text",
  "--color-text-secondary",
  "--color-text-tertiary",
  "--color-ink",
  "--color-on-ink",
  "--color-accent",
  "--color-on-accent",
  "--color-link",
  "--color-focus",
  "--color-control-thumb",
  "--color-success",
  "--color-warning",
  "--color-danger",
  "--shadow-segment",
  "--shadow-surface",
  "--shadow-float",
  "--font-sans",
  "--font-mono",
  "--text-xs",
  "--text-sm",
  "--text-md",
  "--text-lg",
  "--radius-sm",
  "--radius-md",
  "--radius-lg",
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-6",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
] as const;

const FRAME_SCROLLBAR = `@media (hover:hover){*::-webkit-scrollbar{width:8px;height:8px}*::-webkit-scrollbar-track{background:transparent}*::-webkit-scrollbar-thumb{border:2px solid transparent;border-radius:999px;background-color:var(--scrollbar-thumb);background-clip:padding-box}*::-webkit-scrollbar-thumb:hover{background-color:var(--scrollbar-thumb-hover)}}@supports not selector(::-webkit-scrollbar){*{scrollbar-width:thin;scrollbar-color:var(--scrollbar-thumb) transparent}}`;

// Mirrors apps/web/src/ui/tokens.css so macOS WebKit plugin iframes resolve "OMG PingFang SC" in --font-sans.
const FRAME_CJK_FONT = `@font-face{font-family:"OMG PingFang SC";src:local("PingFangSC-Regular"),local("PingFang SC");font-weight:100 400;font-style:normal;unicode-range:U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2A6DF}@font-face{font-family:"OMG PingFang SC";src:local("PingFangSC-Medium"),local("PingFang SC Medium");font-weight:500;font-style:normal;unicode-range:U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2A6DF}@font-face{font-family:"OMG PingFang SC";src:local("PingFangSC-Semibold"),local("PingFang SC Semibold");font-weight:600 900;font-style:normal;unicode-range:U+2E80-2EFF,U+3000-303F,U+3400-4DBF,U+4E00-9FFF,U+F900-FAFF,U+FF00-FFEF,U+20000-2A6DF}`;

export const KIT_CSS_TAG = /<link\b[^>]*href=["']\/_ohmygame\/plugin-ui\.css["'][^>]*>/gi;
export const KIT_SCRIPT_TAG = /<script\b[^>]*src=["']\/_ohmygame\/ui\/1\/index\.js["'][^>]*>\s*<\/script>/gi;
const LIVE_THEME_ATTR = /\bdata-live-theme(?:\s*=\s*(?:"(?:|true|1)"|'(?:|true|1)'|(?:true|1)))?(?=[\s>])/i;

/** Whether a plugin page opts in to in-place theme token updates via `data-live-theme` on its UI kit script tag. */
export function hasLiveThemeOptIn(html: string): boolean {
  const matches = html.match(KIT_SCRIPT_TAG) ?? [];
  return matches.some((tag) => LIVE_THEME_ATTR.test(tag));
}

/** Builds the injected bootstrap script + static font/scrollbar styles + allowlisted host token `<style id="omg-host-tokens">` for a plugin iframe. */
export function buildFrameTokensMarkup(options: {
  appearance: "light" | "dark";
  palette: string;
  lang: string;
  tokenMap: Readonly<Record<string, string>>;
}): string {
  const { appearance, palette, lang, tokenMap } = options;
  let values = "";
  for (const name of PLUGIN_HOST_TOKENS) {
    const val = tokenMap[name];
    if (typeof val === "string" && val && !/[{};<>]/.test(val)) values += `${name}:${val};`;
  }
  const tokenCss = `:root{${values}color-scheme:${appearance}}`;
  const allowedTokens = JSON.stringify(PLUGIN_HOST_TOKENS);
  return `<script>(function(){var r=document.documentElement;r.dataset.appearance=${JSON.stringify(appearance)};r.dataset.palette=${JSON.stringify(palette)};r.lang=${JSON.stringify(lang)};var A=${allowedTokens};addEventListener("pointerdown",function(){r.style.setProperty("--_omg-focus-ring","none")},true);function k(e){if(e.key==="Tab"&&!e.metaKey&&!e.ctrlKey)r.style.removeProperty("--_omg-focus-ring")}addEventListener("keydown",k,true);addEventListener("keyup",k,true);addEventListener("message",function(e){var d=e.data;if(e.source!==parent||!d)return;if(d.omg==="edit"&&(d.command==="undo"||d.command==="redo")){document.execCommand(d.command);return}if(d.omg==="theme"&&(d.appearance==="light"||d.appearance==="dark")&&typeof d.palette==="string"&&d.tokens&&typeof d.tokens==="object"){var v="";for(var i=0;i<A.length;i++){var n=A[i],val=d.tokens[n];if(typeof val==="string"&&val&&!/[{};<>]/.test(val))v+=n+":"+val+";"}r.dataset.appearance=d.appearance;r.dataset.palette=d.palette;var st=document.getElementById("omg-host-tokens");if(st)st.textContent=":root{"+v+"color-scheme:"+d.appearance+"}";dispatchEvent(new CustomEvent("omg-theme-change",{detail:{appearance:d.appearance,palette:d.palette}}))}});var pe=0;function rep(m,s,fc){if(++pe>20)return;parent.postMessage({type:"omg:page-error",message:String(m||"Unknown error").slice(0,1000),stack:s?String(s).slice(0,2000):"",fromConsole:Boolean(fc)},"*")}var ce=console.error;if(typeof ce==="function"){console.error=function(){var parts=[];for(var j=0;j<arguments.length;j++){var a=arguments[j];if(a instanceof Error)parts.push(a.stack||a.message);else if(typeof a==="object"&&a!==null){try{parts.push(JSON.stringify(a))}catch(_){parts.push(String(a))}}else parts.push(String(a))}rep(parts.join(" "),"",true);return ce.apply(console,arguments)}}addEventListener("error",function(e){var er=e.error;rep((er&&er.message)||e.message||er,(er&&er.stack)||(e.filename?e.filename+(e.lineno?":"+e.lineno+(e.colno?":"+e.colno:""):""):""))});addEventListener("unhandledrejection",function(e){var u=e.reason;rep((u&&u.message)||u,u&&u.stack)})})()</script><style>${FRAME_CJK_FONT}${FRAME_SCROLLBAR}</style><style id="omg-host-tokens">${tokenCss}</style>`;
}
