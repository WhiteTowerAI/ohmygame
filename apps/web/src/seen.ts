/** Runs `run` once `element` first comes on screen, so a page of previews doesn't load them all at once. Returns a stop. */
export function onceSeen(element: Element, run: () => void): () => void {
  const watcher = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    watcher.disconnect();
    run();
  });
  watcher.observe(element);
  return () => watcher.disconnect();
}
