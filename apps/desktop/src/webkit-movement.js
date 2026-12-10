// WebKit's WebPage defers replying to hovering mousemove events until the end of the rendering
// update, and WebPageProxy coalesces incoming events into coalescedMouseEvents without adding
// their deltaX/deltaY onto the outer event. Games reading MouseEvent.movementX/Y (including
// pointer-lock FPS cameras) then lose (N-1)/N of mouse motion. Restore the summed delta from
// PointerEvent.getCoalescedEvents() on the outer pointermove and its matching mousemove while
// leaving the coalesced child events untouched.
(() => {
  if (typeof PointerEvent === "undefined" || typeof PointerEvent.prototype.getCoalescedEvents !== "function") return;
  const xDesc = Object.getOwnPropertyDescriptor(MouseEvent.prototype, "movementX");
  const yDesc = Object.getOwnPropertyDescriptor(MouseEvent.prototype, "movementY");
  if (!xDesc?.get || !yDesc?.get) return;
  const origX = xDesc.get;
  const origY = yDesc.get;
  const deltas = new WeakMap();
  let pending = null;

  window.addEventListener(
    "pointermove",
    (event) => {
      if (!event.isTrusted) return;
      const list = event.getCoalescedEvents();
      if (list.length <= 1) {
        pending = null;
        return;
      }
      let dx = 0;
      let dy = 0;
      for (let index = 0; index < list.length; index++) {
        dx += origX.call(list[index]);
        dy += origY.call(list[index]);
      }
      const sum = [dx, dy];
      deltas.set(event, sum);
      pending = { timeStamp: event.timeStamp, sum };
    },
    true,
  );

  window.addEventListener(
    "mousemove",
    (event) => {
      if (event.isTrusted && pending && event.timeStamp === pending.timeStamp) deltas.set(event, pending.sum);
      pending = null;
    },
    true,
  );

  Object.defineProperty(MouseEvent.prototype, "movementX", {
    configurable: true,
    enumerable: xDesc.enumerable,
    get() {
      const summed = deltas.get(this);
      return summed ? summed[0] : origX.call(this);
    },
  });

  Object.defineProperty(MouseEvent.prototype, "movementY", {
    configurable: true,
    enumerable: yDesc.enumerable,
    get() {
      const summed = deltas.get(this);
      return summed ? summed[1] : origY.call(this);
    },
  });
})();
