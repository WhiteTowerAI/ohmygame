# Design

How OhMyGame's interface looks and behaves, for anyone changing the renderer,
people and agents alike. The rules come from the
[PawKit](https://ui.dogxi.me/llms.txt) principles OhMyGame shares and from
what the app has settled on. Copy has its own page:
[UI languages](ui-languages.md).

## Feel

Quiet, soft and tactile. The tool stays nearly colourless so that the work on
it, the art, the game and the canvas, carries the colour. The look is flat:
surfaces are told apart by small steps of grey, not by shadows or heavy
outlines. Motion has a little weight. A screen gets at most one small delight,
such as the pixel pup on first run.

## Rules

1. **Remove what can go.** A screen that needs a tagline, a helper paragraph
   or a second label to make sense needs a better layout instead.
2. **Spacing before decoration.** When something feels off, check spacing and
   alignment first. Group related things tightly and separate groups
   generously, on the 4px grid (`--space-*`).
3. **Flat, layered with grey.** Surfaces are told apart by a step of grey
   and at most a 0.5px edge (`--shadow-edge`); resting cards carry no drop
   shadow. Shadows are for things that float: menus, popovers, dialogs and
   the composer. Rows inside a card are divided by a hairline. Fields (inputs,
   dropdowns) keep a thin outline, firmer while you type.
4. **Few colours, each with one meaning.**
   - `--color-ink` (near white in dark, near black in light) is the primary
     button: the one action a screen leads with.
   - `--color-accent` (blue) is for what is on or selected: switches,
     checkboxes, the chosen tile, the canvas selection. First run and other
     celebratory moments may use it for their one button.
   - Green only means ready or succeeded, red only means destructive or
     failed, amber only means caution.
   - Category hues (`--category-*`) mark kinds of content (image, audio,
     document…) on the canvas and in assets.
   - Everything else is grey.
5. **No slop.** No pills on every row, no gradient washes, no italic serif
   headlines, no divider between every section, no numbered sections, no
   several opacities of one colour where a token exists.
6. **Every state is designed.** Loading, empty, error, success, disabled and
   offline each look intentional. An empty state says what goes here and
   offers the way to add it. A disabled control is a last resort: prefer
   hiding an action that can't apply yet, or saying in a word why it can't.
7. **Respect the cursor and the keyboard.** Everything clickable is a
   `button` or a link, is reachable with Tab and shows `:focus-visible`.
   Hover never changes an element's size. Icon-only buttons have a label
   (`IconButton` requires one).

## Tokens

`src/renderer/ui/tokens.css` holds every value, in three tiers: primitives (the
`--gray-*` ramp and `--hue-*`), semantic roles (`--color-*`, `--shadow-*`), and
component values. Styles read semantic roles only. Dark is the default;
`data-appearance="light"` and `data-palette` (neutral, warm, contrast) switch
them. An element with its own `data-appearance`, such as a theme preview,
resolves the roles again from its own primitives; give it `data-palette` too.
A plugin theme sets the primitives listed in `THEME_TOKENS`
(`src/shared/plugin-manifest.ts`).

| Role      | Tokens                                                                                                                                                                                                                                                                                                                                  |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Surfaces  | `--color-app` (the window), `--color-stage` (behind a game or canvas), `--color-surface` (cards), `--color-surface-raised` (menus, popovers), `--color-fill` (a well inside a card, such as a tray or a pick list)                                                                                                                      |
| States    | `--color-hover`, `--color-selected`, `--color-focus`                                                                                                                                                                                                                                                                                    |
| Lines     | `--color-hairline` (between rows), `--color-border`, `--color-border-strong`                                                                                                                                                                                                                                                            |
| Text      | `--color-text`, `--color-text-secondary`, `--color-text-tertiary`                                                                                                                                                                                                                                                                       |
| Emphasis  | `--color-ink`, `--color-on-ink`, `--color-ink-hover`, `--color-accent`, `--color-on-accent`, `--color-accent-soft` (the tint behind a chosen tile or row)                                                                                                                                                                               |
| Status    | `--color-success`, `--color-danger`, `--color-warning`                                                                                                                                                                                                                                                                                  |
| Elevation | `--shadow-edge` (a card's 0.5px edge), `--shadow-raised` (the composer, project cards), `--shadow-float` (menus, popovers), `--shadow-overlay` (dialogs), `--shadow-surface` (first run only: its cards stand alone on the window, and theme previews draw a window)                                                                    |
| Type      | `--text-xs` 11 · `--text-sm` 12 · `--text-md` 13 (body) · `--text-lg` 15 · `--text-title` 17 · `--text-xl` 20 · `--text-2xl` 24 (first run's titles); `--weight-regular`, `--weight-medium`, `--weight-semibold`                                                                                                                        |
| Shape     | `--radius-sm` 6 · `--radius-md` 8 · `--radius-lg` 12 · `--radius-xl` 18 (first run's cards) · `--radius-pill`. A nested corner is the outer radius minus the padding between them.                                                                                                                                                      |
| Motion    | `--ease-pk` (fades, presses), `--ease-spring` (things that move into place); `--duration-fast` 120ms, `--duration-reveal` 150ms, `--duration-base` 200ms                                                                                                                                                                                |
| Layers    | `--z-*`, lowest first: `--z-dialog`, `--z-popover` (above dialogs, so a dialog's menu shows), `--z-picker`, `--z-app-overlay`, `--z-canvas-menu`, `--z-workspace-tool`, `--z-app-notice`, `--z-window-controls`, `--z-viewer`, `--z-toast`, `--z-tooltip`, `--z-runtime-notice`. Inside a component, small numbers order its own parts. |

`bun run lint` fails when a stylesheet writes out a colour, font size, weight,
radius, shadow or z-index beyond
[its baseline](../scripts/style-values-baseline.json). When a change moves
values onto tokens, run `bun run lint:styles --update` to lock in the lower
counts. If a value truly has no token, add one to `tokens.css` with a comment
saying what it is for.

`styles.css` imports the shared styles in `styles/`, one file per area, in the
order they cascade; keep that order when moving rules. `styles/shell.css` keeps
a few shared component values at its top (the chat column, menus, settings
rows); everything else reads the tokens.

## Components

Reach for `src/renderer/ui/` before writing a new control: `Button` and
`IconButton`, `Switch`, `Checkbox`, `Select`, `Input` and `SearchInput`,
`SegmentedControl`, `Tabs`, `Dialog`, `Sheet`, `Popover`, `DropdownMenu`,
`ContextMenu`, `Tooltip`, `ToastProvider`, `Empty`, `Alert`, `Skeleton`,
`Spinner`, `Kbd` and the rest exported from `ui/index.ts`. Their class names start
with `ui-`, and `test/ui-components.test.tsx` covers them.

- **Buttons**: `primary` (ink) for the screen's one main action, `secondary`
  for the rest, `ghost` in toolbars and rows, `danger` for destructive actions.
  `md` is 30px tall and `sm` 24px; icon buttons are 32 and 26px square. A
  button keeps its width while it loads.
- **Icons** come from `src/renderer/icons.ts` at `size="xs" | "sm" | "md" |
"lg"` (12, 14, 16, 20px), drawn with a 1.25px stroke. One icon set; no
  numeric sizes (`bun run lint:icons`).
- **Lists** are grouped like iOS settings (`SettingsGroup` and `SettingsRow`
  in `settings-parts.tsx`): rows at least 44px tall, an icon, the title, one
  line of quiet meta ("API key · Language · Image" rather than a pill per
  fact), actions on the right.
- **Menus** group by space rather than heavy rules and show shortcuts with
  `Kbd`.
- **Tips**: a `title` shows as the app's own tip (`TooltipLayer`). Give one to
  icon-only controls and to text that may be cut off; a tip that repeats a
  label shown in full doesn't show. Leave counts and labels the icon already
  explains without one.
- **Dialogs** answer one question. Put the main choice first, fold advanced
  settings away, and keep to two short rows of facts rather than paragraphs.

## Layout

- Pages (Home, Projects, Plugins, Settings) centre their content within
  `--page-width`.
- A project is a rail, a title bar and panels (`panel-layout.tsx`); panels fold
  their tools into a menu when narrow (`panel-tools.tsx`).
- Text containers handle long and missing content: truncate a single line
  (with a `title` for the full text), clamp descriptions, and give flex
  children `min-width: 0`.
- Check a change at a narrow window (about 1000×640) as well as a wide one.
  Cards reflow to fewer columns rather than truncating titles.

## Motion

- Things that move into place use `--ease-spring`; fades and presses use
  `--ease-pk`, with the duration tokens rather than literal timings.
- A button, icon button or chip squishes to `scale(0.97)` while held. A
  switch's thumb stretches while held and springs across; a checkbox squishes
  and its mark pops in. Nothing animates longer than 400ms, and an animation
  can be interrupted.
- Animate `transform` and `opacity`; list the properties a transition covers
  rather than `all`.
- Honour `prefers-reduced-motion`: drop movement and keep at most a fade.

## Copy

Short and natural, in the person's language. One line per hint, facts in
rows, no file formats or internals the person doesn't act on. Keep what
matters for safety, permissions and the next step. New UI text goes in both
`src/renderer/locales/en.ts` and `zh-CN.ts`, which use `…` for an ellipsis.
[UI languages](ui-languages.md) has the terms and what stays in English.

## Checking a change

Render it before calling it done; unit tests can't see whether something
looks right. For a visual change:

- Look at it in dark and light, in English and Chinese, at a narrow and a wide
  window, and with keyboard focus on it.
- Walk its loading, empty, error and disabled states, and long and missing
  content.
- Attach screenshots to the PR.
