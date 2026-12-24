import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

// One local Christmas, including windows left open overnight. Remove after December 25, 2026.
export const Christmas = createContext(false);

function period() {
  const now = Date.now();
  const start = new Date(2026, 11, 22).getTime();
  const end = new Date(2026, 11, 26).getTime();
  return { active: start <= now && now < end, next: (now < start ? start : end) - now };
}

export function Christmas2026({ children }: { children: ReactNode }) {
  const [active, setActive] = useState(() => period().active);
  useEffect(() => {
    let timer: number | undefined;
    function update() {
      window.clearTimeout(timer);
      const { active, next } = period();
      setActive(active);
      // Bound the delay because monotonic timers pause during sleep on macOS.
      if (next > 0) timer = window.setTimeout(update, Math.min(next, 60_000));
    }
    update();
    window.addEventListener("focus", update);
    window.addEventListener("pageshow", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", update);
      window.removeEventListener("pageshow", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return <Christmas value={active}>{children}</Christmas>;
}

export function ChristmasHat() {
  if (!useContext(Christmas)) return null;
  return (
    <g className="christmas-hat" transform="rotate(-17 95 28)">
      <path fill="#111827" opacity=".13" d="M-15 26Q105-5 216 27L207 57Q98 39-9 63Z" />
      <g className="christmas-cap">
        <path d="M-1 29C3-11 6-48 48-67C69-76 96-72 113-64C157-43 178-2 206 28L-1 29Z" fill="#d42936" stroke="#ac2132" strokeWidth="4" strokeLinejoin="round" />
        <path d="M-5 24Q19-40 49-56Q79-77 111-62C143-51 164-17 189 14Q100-6-5 24" fill="#f34545" />
        <path d="M72-67Q115-77 157-28Q130-54 105-51Z" fill="#ff7671" />
        <path d="M9 14C20-20 52-37 81-41Q61-30 50 13Z" fill="#b62033" />
        <g className="christmas-tassel">
          <path d="M103-63Q61-91 24-77C-13-63-42-36-50-8L-24 4Q-4-14 18-18Q60-21 81-48Z" fill="#e0383f" />
          <path d="M-45-18Q-8-91 74-70Q36-64 17-47L-31-16Z" fill="#fe5955" />
          <path d="M-40-1Q4-22 31-24Q53-26 77-43Q61-19 20-12Q-7-8-24 6Z" fill="#be2336" />
          <circle cx="-44" cy="1" r="33" fill="#d7dded" stroke="#8f9aaa" strokeOpacity=".52" strokeWidth="5" />
          <circle cx="-45" cy="-3" r="30" fill="#fffaf2" />
          <path fill="#fff" d="M-64-17Q-43-39-25-14Q-46-24-64-6Z" />
        </g>
        <path d="M-9 7Q83-19 197 3Q219 6 218 30Q218 54 196 53Q88 35-6 58Q-25 63-29 42Q-34 15-9 7Z" fill="#dbe2ed" stroke="#a9afbf" strokeOpacity=".78" strokeWidth="5" />
        <path d="M-8 6Q86-17 198 4Q217 6 215 27Q213 42 197 41Q91 23-10 47Q-27 50-28 33Q-31 12-8 6Z" fill="#fffaf3" />
        <path d="M-16 21Q79-12 202 13Q104 3-16 29Z" fill="#fff" />
      </g>
    </g>
  );
}
