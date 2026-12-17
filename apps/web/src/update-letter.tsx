// A letter to people who came over from beta.5, shown once on this computer. Temporary: delete this file, its use
// in app.tsx, `letter` in the locales, its key in choices.ts, its rules in app.css and the line in
// scripts/web-shots.ts at beta.8.
import { useChoice, keepChoice } from "./choices.ts";
import { language, t } from "./i18n.ts";
import { OnboardingPup } from "./pages/onboarding-pup.tsx";
import { Button, Dialog } from "./ui/index.ts";

/** Which letter was read last; first-run setup marks it read, so only people who skipped setup (moved over) see it. */
export const LETTER_KEY = "omg.letterSeen";
export const LETTER = "0.0.0-beta.6";
const WRITTEN = "2026-12-17";
const CONTACTS = [
  { label: "letter.issues", href: "https://github.com/WhiteTowerAI/ohmygame/issues" },
  {
    label: "letter.qq",
    href: "https://qun.qq.com/universal-share/share?ac=1&authKey=65LzSf96ttluVSAPzPKJvrsoQ0NSQHPJnhgJImnnqIik9uK64ljVd%2FzkRWb8Xanz&busi_data=eyJncm91cENvZGUiOiI0NjA3MDY5MjMiLCJ0b2tlbiI6InNUNWR3U05OeVlMZEVCK0YxNUNKckplazliYklGRnV6ZUZGM1NlV29vYVdKNGkrR2g2c28zNG1kdDFFcHllczMiLCJ1aW4iOiIyNDUxMjQwODEifQ%3D%3D&data=CQ5T4W2Ac1NWWg56dH_HQwixT7faVMm5Xq5kZsLgx9TDBGxeqs3mwXNLVUpO83oOUobc1qXBosRKYmWnziWboA&svctype=4&tempid=h5_group_info",
  },
  { label: "letter.discord", href: "https://discord.gg/TkrgvGQ2Zc" },
  { label: "letter.x", href: "https://x.com/ohmygameai" },
] as const;

/** Text with `code` in backticks. */
const withCode = (text: string) => text.split("`").map((part, index) => (index % 2 ? <code key={index}>{part}</code> : part));

export function UpdateLetter({ ready }: { ready: boolean }) {
  const seen = useChoice(LETTER_KEY);
  const close = () => keepChoice(LETTER_KEY, LETTER);
  return (
    <Dialog
      open={ready && seen !== LETTER}
      onClose={close}
      title={t("letter.title")}
      className="update-letter"
      footer={
        <>
          <time className="update-letter-date" dateTime={WRITTEN}>
            {new Intl.DateTimeFormat(language(), { dateStyle: "long", timeZone: "UTC" }).format(Date.parse(WRITTEN))}
          </time>
          <OnboardingPup />
          <Button variant="primary" autoFocus onClick={close}>{t("letter.start")}</Button>
        </>
      }
    >
      <p>{t("letter.opening")}</p>
      <h3>{t("letter.changedTitle")}</h3>
      <ul>
        <li>{withCode(t("letter.engine"))}</li>
        <li>{t("letter.folders")}</li>
        <li>{t("letter.plugins")}</li>
        <li>{t("letter.skills")}</li>
      </ul>
      <h3>{t("letter.rebuildTitle")}</h3>
      <p>{t("letter.rebuild")}</p>
      <h3>{t("letter.makersTitle")}</h3>
      <p>{t("letter.makers")}</p>
      <p className="update-letter-closing">{t("letter.closing")}</p>
      <p className="update-letter-contacts">
        {CONTACTS.map(({ label, href }) => (
          <a key={label} href={href} target="_blank" rel="noreferrer">{t(label)}</a>
        ))}
      </p>
      <p>{t("letter.ahead")}</p>
      <p className="update-letter-sign">{t("letter.sign")}</p>
    </Dialog>
  );
}
