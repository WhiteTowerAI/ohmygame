// Native Solar Linear icons for OhMyGame plugin pages, matching apps/web/src/icons.ts
// (24×24 grid, optical 1.25px stroke width, zero runtime dependencies).
import { OmgElement, css, define, warnOnce } from "./base.js";
import { ICONS } from "./icon-data.js";

const SVG_NS = "http://www.w3.org/2000/svg";

export const ICON_SIZES = Object.freeze({ xs: 12, sm: 14, md: 16, lg: 20 });

/** Optical stroke width on a 24-unit grid that renders at 1.25px on screen. */
export function iconStroke(px) {
  return Math.round(Math.max(1.5, 30 / px) * 1000) / 1000;
}

/** Recognizable missing-glyph placeholder (dashed rounded square with slash) when an unknown icon name is requested. */
const FALLBACK_SHAPES = Object.freeze([
  "M5 3H19C20.1 3 21 3.9 21 5V19C21 20.1 20.1 21 19 21H5C3.9 21 3 20.1 3 19V5C3 3.9 3.9 3 5 3Z",
  "M7 17L17 7",
]);

/** Internal circle-check glyph for `<omg-banner tone="good">` and `omg.toast(..., { tone: "good" })`. */
export const CHECK_CIRCLE_SHAPES = Object.freeze([
  ["c", 12, 12, 10],
  "M8.5 12.5L10.5 14.5L15.5 9.5",
]);

/** Builds an SVG element strictly from allowlisted geometry shapes (never HTML string interpolation). */
export function renderIconShapes(doc, shapes, size = "md", attrs = undefined) {
  const px = typeof size === "number" ? size : (ICON_SIZES[size] ?? ICON_SIZES.md);
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(px));
  svg.setAttribute("height", String(px));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(iconStroke(px)));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value !== undefined && value !== null) svg.setAttribute(key, String(value));
    }
  }
  for (const shape of shapes) {
    if (typeof shape === "string") {
      const path = doc.createElementNS(SVG_NS, "path");
      path.setAttribute("d", shape);
      svg.append(path);
    } else if (shape[0] === "f") {
      const path = doc.createElementNS(SVG_NS, "path");
      path.setAttribute("d", shape[1]);
      path.setAttribute("fill", "currentColor");
      path.setAttribute("stroke", "none");
      svg.append(path);
    } else {
      const circle = doc.createElementNS(SVG_NS, "circle");
      circle.setAttribute("cx", String(shape[1]));
      circle.setAttribute("cy", String(shape[2]));
      circle.setAttribute("r", String(shape[3]));
      if (shape[0] === "fc") {
        circle.setAttribute("fill", "currentColor");
        circle.setAttribute("stroke", "none");
      }
      svg.append(circle);
    }
  }
  return svg;
}

/** Creates an inline SVG for a canonical icon name, for reuse inside SDK components. */
export function createIconSvg(doc, name, size = "md", attrs = { "aria-hidden": "true" }) {
  const shapes = Object.hasOwn(ICONS, name) ? ICONS[name] : FALLBACK_SHAPES;
  return renderIconShapes(doc, shapes, size, attrs);
}

/**
 * `<omg-icon name size="xs|sm|md|lg">`: draws one of OhMyGame's native Solar
 * Linear interface icons on a 24×24 grid with optical stroke scaling, inheriting
 * `currentColor`. Decorative (`aria-hidden`) by default; set `label` or
 * `aria-label` when standalone and meaningful.
 *
 * @attr {OmgIconName} name - Canonical icon name from OhMyGame's icon catalog.
 * @attr {"xs" | "sm" | "md" | "lg"} size - Glyph size in pixels: `xs` (12), `sm` (14), `md` (16, default), `lg` (20).
 * @attr {string} label - Optional accessible name for a standalone meaningful icon.
 * @attr {string} aria-label - Optional accessible name for a standalone meaningful icon.
 * @part svg - The rendered SVG glyph.
 */
class OmgIcon extends OmgElement {
  static observedAttributes = ["name", "size", "label", "aria-label"];
  static styles = [
    css(`
      :host { display: inline-flex; align-items: center; justify-content: center; flex: none; vertical-align: middle; line-height: 0; }
      svg { display: block; flex: none; }
      svg.missing { opacity: 0.55; stroke-dasharray: 2.5 2; }
    `),
  ];
  static template = `<span class="wrap"></span>`;

  update() {
    const rawName = (this.getAttribute("name") ?? "").trim();
    const validName = rawName && Object.hasOwn(ICONS, rawName);
    if (rawName && !validName) {
      warnOnce(`<omg-icon> unknown name "${rawName}". Use a documented omg-icon name.`);
    }
    const rawSize = this.getAttribute("size");
    const validSize = rawSize === null || rawSize === "" || Object.hasOwn(ICON_SIZES, rawSize);
    if (!validSize) {
      warnOnce(`<omg-icon> invalid size "${rawSize}". Use "xs", "sm", "md", or "lg".`);
    }
    const size = validSize && rawSize ? rawSize : "md";
    const accessible = (this.getAttribute("label") || this.getAttribute("aria-label") || "").trim();
    const svg = renderIconShapes(this.ownerDocument, validName ? ICONS[rawName] : FALLBACK_SHAPES, size, {
      part: "svg",
      ...(accessible ? { role: "img", "aria-label": accessible } : { "aria-hidden": "true" }),
      ...(!validName ? { class: "missing", "data-missing": rawName || "empty" } : {}),
    });
    this.shadowRoot.querySelector(".wrap").replaceChildren(svg);
  }
}

define("omg-icon", OmgIcon);
