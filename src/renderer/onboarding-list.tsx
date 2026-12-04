import { useRef, useState, type ReactNode } from "react";

/**
 * PawKit Fluid Hover container: one soft highlight glides between `[data-fluid-row]`
 * items instead of flickering from row to row.
 */
export function FluidList({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: 0, height: 0, visible: false });

  function updateFromTarget(target: EventTarget | null) {
    const container = containerRef.current;
    const row = (target as HTMLElement | null)?.closest?.(
      "[data-fluid-row]",
    ) as HTMLElement | null;
    if (!container || !row || !container.contains(row)) {
      setBox((current) =>
        current.visible ? { ...current, visible: false } : current,
      );
      return;
    }
    setBox({
      top: row.offsetTop,
      height: row.offsetHeight,
      visible: true,
    });
  }

  return (
    <div
      ref={containerRef}
      className={`onboarding-list${className ? ` ${className}` : ""}`}
      onPointerOver={(event) => {
        if (event.pointerType === "mouse") updateFromTarget(event.target);
      }}
      onPointerLeave={() =>
        setBox((current) =>
          current.visible ? { ...current, visible: false } : current,
        )
      }
    >
      <span
        aria-hidden="true"
        className={`onboarding-fluid-highlight${box.visible ? " is-visible" : ""}`}
        style={{
          transform: `translateY(${box.top}px)`,
          height: `${box.height}px`,
        }}
      />
      {children}
    </div>
  );
}
