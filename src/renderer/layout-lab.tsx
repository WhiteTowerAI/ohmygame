// LAB ONLY — not for merging. A floating panel that switches the project page
// between the flat layout and cards, with the knobs worth comparing.
import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { readPalette, setAppearance, setPalette, type Palette } from "./appearance.js";
import "./layout-lab.css";

export interface LabState {
  layout: "flat" | "cards";
  titlebar: "merged" | "separate";
  gap: number;
  radius: number;
  edge: "fill" | "ring" | "raised";
  canvas: "default" | "deep";
  type: "current" | "relaxed";
  nav: "rail" | "sidebar";
  light: "lines" | "soft";
  mac: boolean;
  open: boolean;
}

const KEY = "layout-lab";
const PRESETS: Record<string, Omit<LabState, "mac" | "open">> = {
  "现在": { layout: "flat", titlebar: "merged", gap: 8, radius: 12, edge: "fill", canvas: "default", type: "current", nav: "rail", light: "lines" },
  "旧版卡片": { layout: "cards", titlebar: "separate", gap: 6, radius: 12, edge: "fill", canvas: "default", type: "current", nav: "rail", light: "lines" },
  "Rune 式": { layout: "cards", titlebar: "separate", gap: 8, radius: 10, edge: "raised", canvas: "deep", type: "current", nav: "rail", light: "lines" },
  "提案": { layout: "cards", titlebar: "separate", gap: 8, radius: 10, edge: "raised", canvas: "deep", type: "relaxed", nav: "rail", light: "lines" },
  "新布局": { layout: "cards", titlebar: "separate", gap: 8, radius: 10, edge: "raised", canvas: "deep", type: "relaxed", nav: "sidebar", light: "soft" },
};
let state: LabState = { ...PRESETS["现在"]!, mac: true, open: true, ...JSON.parse((typeof localStorage === "undefined" ? undefined : localStorage.getItem(KEY)) ?? "{}") };
const listeners = new Set<() => void>();
const desktop = typeof window !== "undefined" && !!window.ohMyGameDesktop;

function apply() {
  const root = document.documentElement;
  root.dataset.labLayout = state.layout;
  root.dataset.labTitlebar = state.titlebar;
  root.dataset.labEdge = state.edge;
  root.dataset.labCanvas = state.canvas;
  root.dataset.labType = state.type;
  root.dataset.labNav = state.nav;
  root.dataset.labLight = state.light;
  root.style.setProperty("--lab-gap", `${state.gap}px`);
  root.style.setProperty("--lab-radius", `${state.radius}px`);
  // The desktop app draws its own window buttons; only a browser simulates them.
  if (desktop) return;
  root.classList.toggle("desktop-macos", state.mac);
  root.classList.toggle("lab-mac", state.mac);
}

export function setLab(next: Partial<LabState>) {
  set(next);
}

function set(next: Partial<LabState>) {
  state = { ...state, ...next };
  localStorage.setItem(KEY, JSON.stringify(state));
  apply();
  for (const listener of listeners) listener();
}

export function useLab(): LabState {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => state, () => state);
}

function Choice<T extends string | number>({ label, value, options, onChange, disabled }: { label: string; value: T; options: Array<[T, string]>; onChange: (value: T) => void; disabled?: boolean }) {
  return <div className={`lab-row${disabled ? " is-disabled" : ""}`}>
    <span>{label}</span>
    <div className="lab-seg">
      {options.map(([option, text]) => <button key={String(option)} type="button" aria-pressed={option === value} onClick={() => onChange(option)}>{text}</button>)}
    </div>
  </div>;
}

function Panel() {
  const lab = useLab();
  const appearance = useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => document.documentElement.dataset.appearance ?? "dark");
  const palette = useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => readPalette());
  if (!lab.open) return <button type="button" className="lab-fab" onClick={() => set({ open: true })}>布局对比</button>;
  const cards = lab.layout === "cards";
  const current = Object.entries(PRESETS).find(([, preset]) => (Object.keys(preset) as Array<keyof typeof preset>).every((key) => preset[key] === lab[key]))?.[0];
  return <div className="lab-panel">
    <header><strong>布局对比</strong><button type="button" onClick={() => set({ open: false })}>收起</button></header>
    <div className="lab-presets">
      {Object.keys(PRESETS).map((name) => <button key={name} type="button" aria-pressed={current === name} onClick={() => set(PRESETS[name]!)}>{name}</button>)}
    </div>
    <Choice label="布局" value={lab.layout} options={[["flat", "平铺"], ["cards", "卡片"]]} onChange={(layout) => set({ layout })} />
    <Choice label="顶栏" value={lab.titlebar} options={[["merged", "标签在顶栏"], ["separate", "独立一行"]]} onChange={(titlebar) => set({ titlebar })} />
    <Choice label="间距" disabled={!cards} value={lab.gap} options={[[4, "4"], [6, "6"], [8, "8"], [12, "12"]]} onChange={(gap) => set({ gap })} />
    <Choice label="圆角" disabled={!cards} value={lab.radius} options={[[8, "8"], [10, "10"], [12, "12"]]} onChange={(radius) => set({ radius })} />
    <Choice label="卡片边" disabled={!cards} value={lab.edge} options={[["fill", "只靠底色"], ["ring", "细描边"], ["raised", "描边+浅影"]]} onChange={(edge) => set({ edge })} />
    <Choice label="底色" disabled={!cards} value={lab.canvas} options={[["default", "默认"], ["deep", "加深"]]} onChange={(canvas) => set({ canvas })} />
    <Choice label="排版" value={lab.type} options={[["current", "现在"], ["relaxed", "舒展"]]} onChange={(type) => set({ type })} />
    <Choice label="导航" value={lab.nav} options={[["rail", "图标栏"], ["sidebar", "展开侧栏"]]} onChange={(nav) => set({ nav })} />
    <Choice label="浅色" value={lab.light} options={[["lines", "描边"], ["soft", "柔和"]]} onChange={(light) => set({ light })} />
    <Choice label="外观" value={appearance === "light" ? "light" : "dark"} options={[["dark", "深色"], ["light", "浅色"]]} onChange={(value) => { setAppearance(value); set({}); }} />
    <Choice label="配色" value={palette} options={[["neutral", "中性"], ["warm", "暖色"], ["contrast", "高对比"]] as Array<[Palette, string]>} onChange={(value) => { setPalette(value); set({}); }} />
    {desktop ? null : <Choice label="窗口按钮" value={lab.mac ? "on" : "off"} options={[["on", "模拟 macOS"], ["off", "无"]]} onChange={(value) => set({ mac: value === "on" })} />}
  </div>;
}

export function mountLayoutLab() {
  apply();
  const host = document.createElement("div");
  host.className = "lab-host";
  document.body.append(host);
  createRoot(host).render(<><div className="lab-lights" aria-hidden="true"><i /><i /><i /></div><Panel /></>);
}
