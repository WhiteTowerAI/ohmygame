// What every OhMyGame page component shares. Components draw in their own
// Shadow DOM from the app's tokens, which the bridge sets on the page's
// :root and which reach every shadow tree. A plugin customizes them only
// through their attributes, CSS custom properties and `::part()`.
//
// `--omg-accent` is the plugin's brand colour, the app's accent by default,
// and `--omg-on-accent` the text that goes on it.
// Components use it only for the busy spinner, controls that are on, and
// links; buttons stay ink.

/** A stylesheet shared by every instance of a component. */
export function css(text) {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(text);
  return sheet;
}

const BASE = css(`
  :host { box-sizing: border-box; }
  :host([hidden]) { display: none !important; }
  *, *::before, *::after { box-sizing: inherit; }
  [hidden] { display: none !important; }
  /* A paragraph placed in a component is spaced by the component, not by its margins. */
  ::slotted(p) { margin: 0; }
  :where(button, a[href], summary, select, input, textarea, dialog, [tabindex]) { outline: 0; }
  :where(button, a[href], summary, select, input:is([type="checkbox"], [type="radio"], [type="range"], [type="file"]), [role="button"], [role="tab"]):focus-visible {
    outline: var(--_omg-focus-ring, 2px solid var(--color-focus));
    outline-offset: 2px;
  }
  @media (hover: hover) {
    *::-webkit-scrollbar { width: 8px; height: 8px; }
    *::-webkit-scrollbar-track { background: transparent; }
    *::-webkit-scrollbar-thumb { border: 2px solid transparent; border-radius: var(--radius-pill, 999px); background-color: var(--scrollbar-thumb, rgb(128 128 128 / 25%)); background-clip: padding-box; }
    *::-webkit-scrollbar-thumb:hover { background-color: var(--scrollbar-thumb-hover, rgb(128 128 128 / 40%)); }
  }
  @supports not selector(::-webkit-scrollbar) {
    * { scrollbar-width: thin; scrollbar-color: var(--scrollbar-thumb, rgb(128 128 128 / 25%)) transparent; }
  }
  @keyframes omg-spin { to { transform: rotate(360deg); } }
  .spinner {
    width: 12px; height: 12px; flex: none; border-radius: var(--radius-pill);
    border: 2px solid currentColor; border-right-color: transparent;
    animation: omg-spin 0.8s linear infinite;
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition-duration: 0.01ms !important; }
    .spinner { animation-duration: 2.4s; }
  }
`);

const warned = new Set();

/** Tells a plugin's author once, in the page's console. */
export function warnOnce(message) {
  if (warned.has(message)) return;
  warned.add(message);
  console.warn(`[OhMyGame] ${message}`);
}

const ARROW_NAV_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
const NON_TEXT_INPUTS = new Set(["checkbox", "radio", "range", "button", "submit", "reset", "file", "color", "image"]);
const watchedDocs = new WeakSet();

function isEditableTarget(target) {
  if (!target || typeof target !== "object") return false;
  const tag = /** @type {Element} */ (target).localName;
  if (tag === "textarea") return true;
  if (tag === "input") return !NON_TEXT_INPUTS.has((/** @type {HTMLInputElement} */ (target).type || "text").toLowerCase());
  return Boolean(/** @type {HTMLElement} */ (target).isContentEditable);
}

/** Suppresses WebKit/Chromium pointer-click and initial-load `:focus-visible` rings globally while preserving keyboard navigation rings. */
function watchModality(doc) {
  if (!doc?.documentElement || watchedDocs.has(doc)) return;
  watchedDocs.add(doc);
  const root = doc.documentElement;
  root.style.setProperty("--_omg-focus-ring", "none");
  const onTab = (event) => {
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.isComposing) root.style.removeProperty("--_omg-focus-ring");
  };
  doc.addEventListener("pointerdown", () => root.style.setProperty("--_omg-focus-ring", "none"), true);
  doc.addEventListener("keyup", onTab, true);
  doc.addEventListener(
    "keydown",
    (event) => {
      onTab(event);
      if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing || !ARROW_NAV_KEYS.has(event.key)) return;
      const target = /** @type {Element | undefined} */ (event.composedPath?.()[0] ?? event.target);
      if (!isEditableTarget(target) && target?.getAttribute?.("role") !== "combobox") root.style.removeProperty("--_omg-focus-ring");
    },
    true,
  );
}

if (typeof document !== "undefined") watchModality(document);

/** A component: its template is static HTML, and attributes fill it as text. */
export class OmgElement extends HTMLElement {
  /** @type {CSSStyleSheet[]} */
  static styles = [];
  static template = "";
  static delegatesFocus = false;
  /** What to use instead, when the component is deprecated; matches its `@deprecated` tag. */
  static deprecated = undefined;
  /** What to use instead of each deprecated attribute; matches its `@deprecated attr` tags. Each must be observed, to warn when a script sets it later. */
  static deprecatedAttributes = {};

  constructor() {
    super();
    const type = /** @type {typeof OmgElement} */ (this.constructor);
    const root = this.attachShadow({ mode: "open", delegatesFocus: type.delegatesFocus });
    root.adoptedStyleSheets = [BASE, ...type.styles];
    root.innerHTML = type.template;
  }

  /** The element of this component's shadow tree with the given part. */
  part(name) {
    return this.shadowRoot.querySelector(`[part~="${name}"]`);
  }

  connectedCallback() {
    watchModality(this.ownerDocument);
    const type = /** @type {typeof OmgElement} */ (this.constructor);
    if (type.deprecated) warnOnce(`<${this.localName}> is deprecated: ${type.deprecated}`);
    for (const name of Object.keys(type.deprecatedAttributes)) if (this.hasAttribute(name)) this.#warnAttribute(name);
    this.update();
  }

  attributeChangedCallback(name, _previous, value) {
    if (value !== null && Object.hasOwn(/** @type {typeof OmgElement} */ (this.constructor).deprecatedAttributes, name)) this.#warnAttribute(name);
    if (this.isConnected) this.update();
  }

  #warnAttribute(name) {
    const reason = /** @type {typeof OmgElement} */ (this.constructor).deprecatedAttributes[name];
    warnOnce(`<${this.localName}>'s ${name} is deprecated: ${reason}`);
  }

  /** Draws the component from its attributes. */
  update() {}
}

/** Sets an element's text, hiding it when there is none. */
export function text(element, value) {
  element.textContent = value ?? "";
  element.hidden = !value;
}

/** Whether a slot has elements or non-blank text assigned. */
export function filled(slot) {
  return slot
    .assignedNodes({ flatten: true })
    .some((node) => node.nodeType === Node.ELEMENT_NODE || node.textContent.trim());
}

/** Whether a slot has at least one non-hidden element or non-blank text node assigned. */
export function visibleSlot(slot) {
  return slot
    .assignedNodes({ flatten: true })
    .some((node) => (node.nodeType === Node.ELEMENT_NODE && !/** @type {HTMLElement} */ (node).hidden) || (node.nodeType === Node.TEXT_NODE && node.textContent.trim()));
}

/** Defines a component once, so a page may load the components twice. */
export function define(name, component) {
  if (!customElements.get(name)) customElements.define(name, component);
}

// Follow focus across the components' open shadow roots.
export function activeElement(root = document) {
  let active = root.activeElement;
  while (active?.shadowRoot?.activeElement)
    active = active.shadowRoot.activeElement;
  return active;
}

export function containsFocus(host) {
  let node = activeElement(host.ownerDocument);
  while (node) {
    if (node === host) return true;
    node = node.parentNode || node.host;
  }
  return false;
}

const UI_WORDS = {
  en: {
    close: "Close",
    loading: "Loading…",
    noResults: "No results",
    noData: "No data",
    pagination: "Pagination",
    previous: "Previous",
    next: "Next",
    chooseFiles: "Choose files",
    dropFiles: "or drop files here",
    clear: "Clear",
    rejectedFiles: "Check the file type and number of files.",
    previewImage: "Preview image",
    confirm: "Confirm",
    cancel: "Cancel",
  },
  "zh-CN": {
    close: "关闭",
    loading: "加载中…",
    noResults: "无匹配结果",
    noData: "暂无数据",
    pagination: "分页",
    previous: "上一页",
    next: "下一页",
    chooseFiles: "选择文件",
    dropFiles: "或将文件拖放到此处",
    clear: "清除",
    rejectedFiles: "请检查文件类型与数量。",
    previewImage: "预览图片",
    confirm: "确认",
    cancel: "取消",
  },
};

/** Built-in fallback label for `doc`'s `<html lang>` (`en` or `zh-CN`). */
export function uiText(doc, key) {
  const lang = doc?.documentElement?.lang ?? "";
  const table = lang.startsWith("zh") ? UI_WORDS["zh-CN"] : UI_WORDS.en;
  return table[key] ?? UI_WORDS.en[key] ?? key;
}
