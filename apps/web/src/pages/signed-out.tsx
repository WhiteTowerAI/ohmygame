import { navigate } from "../app.tsx";
import { useCanManageHost } from "../engine.ts";
import { t } from "../i18n.ts";
import { Button } from "../ui/index.ts";
import { Gate, WithCommand } from "./parts.tsx";

export function SignedOut() {
  return useCanManageHost() ? (
    <Gate title={t("gate.openFromTerminal")} description={<WithCommand text="gate.openHint" command="omg open" />} />
  ) : (
    <Gate
      title={t("gate.notPaired")}
      description={<WithCommand text="gate.notPairedHint" command="omg device pair" />}
      action={
        <Button variant="primary" onClick={() => navigate("/pair")}>
          {t("gate.pairTitle")}
        </Button>
      }
    />
  );
}
