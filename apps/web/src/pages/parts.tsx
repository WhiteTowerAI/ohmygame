// Pieces the pages share.
import { useGenerating } from "../engine.ts";
import { t } from "../i18n.ts";
import { Spinner } from "../ui/index.ts";

/** "2 generating", while paid jobs run anywhere. */
export function Generating({ paid }: { paid: Set<string> }) {
  const count = useGenerating(paid).length;
  if (!count) return null;
  return (
    <span className="generating" role="status">
      <Spinner size={14} />
      {t("projects.generating", { count })}
    </span>
  );
}
