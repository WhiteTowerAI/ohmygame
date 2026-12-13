import { type PointerEvent, useId, useMemo, useRef, useState } from "react";

/** Rectangles use pixel boundaries, brushes use pixel indices. The engine takes these same source coordinates. */
export type Stroke = { tool: "brush" | "erase" | "rect"; size: number; points: number[] };
type Point = [number, number];

interface RegionProps {
  width: number;
  height: number;
  strokes: Stroke[];
  onChange: (next: Stroke[]) => void;
  tool: Stroke["tool"];
  size: number;
  disabled: boolean;
  label: string;
}

function mark({ tool, size, points }: Stroke, key: number) {
  const color = tool === "erase" ? "black" : "white";
  const x = points[0]!;
  const y = points[1]!;
  if (tool === "rect") return <rect key={key} x={x} y={y} width={points[2]! - x} height={points[3]! - y} fill={color} />;
  if (points.length === 2) return <circle key={key} cx={x + 0.5} cy={y + 0.5} r={size / 2} fill={color} />;
  return <polyline key={key} transform="translate(.5 .5)" points={points.join(" ")} stroke={color} strokeWidth={size} strokeLinecap="round" strokeLinejoin="round" fill="none" />;
}

/** A mask over the picture. White adds to the selection and black takes away, in the order drawn. */
export function ImageRegion({ width, height, strokes, onChange, tool, size, disabled, label }: RegionProps) {
  const mask = useId();
  const marks = useMemo(() => strokes.map(mark), [strokes]);
  const remaining = 16_000 - strokes.reduce((sum, stroke) => sum + stroke.points.length / 2, 0);
  const blocked = disabled || strokes.length >= 200 || remaining < (tool === "rect" ? 2 : 1);
  const [tip, setTip] = useState<Point>();
  const [draft, setDraft] = useState<Stroke>();
  const drag = useRef<{ id: number; start: Point; stroke: Stroke } | undefined>(undefined);

  function point(event: PointerEvent<SVGSVGElement>): Point {
    const bounds = event.currentTarget.getBoundingClientRect();
    const pixel = (n: number, limit: number) => Math.max(0, tool === "rect" ? Math.min(limit, Math.round(n)) : Math.min(limit - 1, Math.floor(n)));
    return [pixel(((event.clientX - bounds.left) / bounds.width) * width, width), pixel(((event.clientY - bounds.top) / bounds.height) * height, height)];
  }

  function move(event: PointerEvent<SVGSVGElement>) {
    if (blocked || !event.isPrimary) return;
    const next = point(event);
    if (tool !== "rect") setTip(next);
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    const stroke = active.stroke;
    if (stroke.tool === "rect") {
      const [x, y] = active.start;
      active.stroke = { ...stroke, points: [Math.min(x, next[0]), Math.min(y, next[1]), Math.max(x, next[0]), Math.max(y, next[1])] };
    } else {
      const { points } = stroke;
      if (points.length >= remaining * 2 || (points.at(-2) === next[0] && points.at(-1) === next[1])) return;
      active.stroke = { ...stroke, points: [...points, ...next] };
    }
    setDraft(active.stroke);
  }

  function cancel(event: PointerEvent<SVGSVGElement>) {
    if (drag.current?.id !== event.pointerId) return;
    drag.current = undefined;
    setDraft(undefined);
    setTip(undefined);
  }

  return (
    <svg
      className="image-region"
      aria-label={label}
      aria-disabled={blocked}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      onPointerDown={(event) => {
        if (blocked || !event.isPrimary || event.button !== 0 || drag.current || (tool === "erase" && !strokes.length)) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const start = point(event);
        const stroke = { tool, size, points: tool === "rect" ? [...start, ...start] : start };
        drag.current = { id: event.pointerId, start, stroke };
        setDraft(stroke);
        setTip(start);
      }}
      onPointerMove={move}
      onPointerUp={(event) => {
        if (drag.current?.id !== event.pointerId) return;
        move(event);
        const { stroke } = drag.current;
        cancel(event);
        if (blocked) return;
        if (stroke.tool === "rect" && (stroke.points[0] === stroke.points[2] || stroke.points[1] === stroke.points[3])) return;
        onChange([...strokes, stroke]);
      }}
      onPointerCancel={cancel}
      onLostPointerCapture={cancel}
      onPointerLeave={() => setTip(undefined)}
    >
      <mask id={mask} maskUnits="userSpaceOnUse" x={0} y={0} width={width} height={height}>
        {marks}
        {draft && mark(draft, -1)}
      </mask>
      <rect className="image-region-selection" width={width} height={height} mask={`url(#${mask})`} />
      {!blocked && tip && tool !== "rect" && <circle className="image-region-tip" cx={tip[0] + 0.5} cy={tip[1] + 0.5} r={size / 2} pointerEvents="none" />}
    </svg>
  );
}
