import { useLayoutEffect, useRef, useState } from "react";

/** Read the shared CSS column count so project and example limits follow the grid. */
export function useProjectShelfLayout() {
  const sectionRef = useRef<HTMLElement>(null);
  const [columns, setColumns] = useState(4);

  useLayoutEffect(() => {
    const section = sectionRef.current;
    const heading = section?.querySelector(".home-section-head");
    if (!section || !heading) return;
    const update = () => {
      const count = Number.parseInt(getComputedStyle(heading).getPropertyValue("--project-shelf-columns"), 10);
      if (count >= 2 && count <= 5) setColumns(count);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(section);
    return () => observer.disconnect();
  }, []);

  return { sectionRef, columns };
}
