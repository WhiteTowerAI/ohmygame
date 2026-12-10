// OhMyGame's GameIcon (game-icon.tsx): an icon from the game icon pack in a rounded tile of its tone, for content
// such as an empty state; interface icons stay in icons.ts. Its styles come with OhMyGame's game-icon.css.
import book from "./game-icons/book.svg";
import controller from "./game-icons/controller.svg";
import ghost from "./game-icons/ghost.svg";
import internet from "./game-icons/internet.svg";
import palette from "./game-icons/palette.svg";
import puzzle from "./game-icons/puzzle-01.svg";

const GAME_ICONS = { book, controller, ghost, internet, palette, "puzzle-01": puzzle } as const;
/** Tones as whole class names: the style copy keeps the classes the code names. Add one when a page needs it. */
const TONES = { neutral: "is-neutral" } as const;

export function GameIcon({ name, tone, size = 40 }: { name: keyof typeof GAME_ICONS; tone: keyof typeof TONES; size?: number }) {
  return (
    <span className={`game-icon ${TONES[tone]}`} style={{ width: size, height: size }} aria-hidden="true">
      <span style={{ maskImage: `url("${GAME_ICONS[name]}")` }} />
    </span>
  );
}
