import { isLocal } from "../engine.ts";
import { t } from "../i18n.ts";
import { Gate, WithCommand } from "./parts.tsx";

export function SignedOut() {
  return isLocal() ? (
    <Gate title={t("gate.openFromTerminal")} description={<WithCommand text="gate.openHint" command="omg open" />} />
  ) : (
    <Gate title={t("gate.notPaired")} description={<WithCommand text="gate.notPairedHint" command="omg device pair" />} />
  );
}
