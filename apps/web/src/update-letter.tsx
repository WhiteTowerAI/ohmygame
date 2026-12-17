// A letter to people who came over from beta.5, shown once on this computer. Temporary: delete this file, its use
// in app.tsx, `letter` in the locales, its key in choices.ts and the line in scripts/web-shots.ts at beta.8.
import { useChoice, keepChoice } from "./choices.ts";
import { t } from "./i18n.ts";
import { Button, Dialog } from "./ui/index.ts";

/** Which letter was read last; first-run setup marks it read, so only people who skipped setup (moved over) see it. */
export const LETTER_KEY = "omg.letterSeen";
export const LETTER = "0.0.0-beta.6";

export function UpdateLetter({ ready }: { ready: boolean }) {
  const seen = useChoice(LETTER_KEY);
  const close = () => keepChoice(LETTER_KEY, LETTER);
  return (
    <Dialog
      open={ready && seen !== LETTER}
      onClose={close}
      title={t("letter.title")}
      className="update-letter"
      footer={<Button variant="primary" onClick={close}>{t("letter.start")}</Button>}
    >
      <p>{t("letter.opening")}</p>
      <h3>{t("letter.changedTitle")}</h3>
      <ul>
        <li>{t("letter.engine")}</li>
        <li>{t("letter.folders")}</li>
        <li>{t("letter.agents")}</li>
        <li>{t("letter.more")}</li>
      </ul>
      <h3>{t("letter.movedTitle")}</h3>
      <p>{t("letter.moved")}</p>
      <h3>{t("letter.pluginsTitle")}</h3>
      <p>{t("letter.plugins")}</p>
      <p className="update-letter-closing">{t("letter.closing")}</p>
      <p className="update-letter-sign">{t("letter.sign")}</p>
    </Dialog>
  );
}
