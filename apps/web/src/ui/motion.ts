/** How to scroll for the person: smoothly, unless they asked their system for less motion. */
export function scrollMotion(): ScrollBehavior {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
