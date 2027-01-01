// Skill Studio's clean-room Sandbox Lab panel: runs isolated agent sessions in `<studio>/sandbox` staging ONLY
// `ohmygame` + the Studio's candidate Skill(s) (or `ohmygame` alone for Baseline A/B comparison), detects whether the
// Skill triggered during the turn, manages saved regression test cases, and pipes structured feedback back to the
// authoring chat on the left.
import type { ChatItem } from "@omg/protocol";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { projectClient } from "../engine.ts";
import { t } from "../i18n.ts";
import { ArrowLeft, Check, CircleCheck, DangerCircle, Diskette, Gamepad2, MessageSquarePlus, Play, Plus, RotateCcw, Spinner, Trash2, TriangleAlert } from "../icons.ts";
import { Alert, Button, Dialog, Field, IconButton, Input, SegmentedControl, Textarea, useToast } from "../ui/index.ts";
import { ChatInput, ChatPane, useChat } from "./chat.tsx";
import type { OpenFile } from "./project.tsx";
import type { ProjectSkillStudio, SkillLabCase } from "./studio-hooks.ts";

type Client = ReturnType<typeof projectClient>;
type LabMode = "natural" | "direct" | "baseline";

export const SKILL_LAB_PANEL = "ohmygame/skill-lab";
export const SKILL_LAB_BASELINE_PANEL = "ohmygame/skill-lab-baseline";

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

/** Inspects the latest turn's tool steps to detect whether any Studio Skill was actually read or invoked. */
function detectTurnTrigger(items: readonly ChatItem[], skillNames: readonly string[], status: string) {
  let lastUserIndex = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]?.kind === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex < 0) return undefined;
  const userItem = items[lastUserIndex] as Extract<ChatItem, { kind: "user" }>;
  const turnItems = items.slice(lastUserIndex + 1);
  const triggered = new Set<string>();
  const lowerNames = skillNames.map((name) => ({ name, lower: name.toLowerCase() }));

  for (const item of turnItems) {
    if (item.kind !== "tool") continue;
    const target = (item.step?.target ?? "").toLowerCase();
    const title = item.title.toLowerCase();
    const detail = (item.detail ?? "").toLowerCase();
    const stepName = (item.step?.name ?? "").toLowerCase();
    for (const { name, lower } of lowerNames) {
      const readsSkillMd =
        (target.includes(`${lower}/skill.md`) || target.includes(`${lower}\\skill.md`) || title.includes(`${lower}/skill.md`)) &&
        !target.includes("ohmygame-skill");
      const invokesSkillTool =
        stepName === "skill" && (target.includes(lower) || title.includes(lower) || detail.includes(lower));
      const runsSkillShow =
        item.step?.action === "command" && (target.includes(`skill show ${lower}`) || target.includes(`skill/show ${lower}`));
      if (readsSkillMd || invokesSkillTool || runsSkillShow) triggered.add(name);
    }
  }

  const agentTexts = turnItems
    .filter((item): item is Extract<ChatItem, { kind: "agent" }> => item.kind === "agent" && Boolean(item.text.trim()))
    .map((item) => item.text.trim());
  const errored =
    status === "idle" &&
    turnItems.some((item) => item.kind === "note" && (item.about === "error" || item.about === "limit" || item.about === "signedOut"));
  const finished = status === "idle" && !errored && (agentTexts.length > 0 || turnItems.some((item) => item.kind === "tool"));
  return {
    finished,
    errored,
    working: status === "working" || status === "waiting",
    triggered: [...triggered],
    prompt: userItem.text,
    replySummary: agentTexts.at(-1)?.slice(0, 600) ?? "",
  };
}

export function SkillLab({
  client,
  root,
  studio,
  onSendFeedback,
  onOpenFile,
  onOpenGame,
  onStudioChanged,
}: {
  client: Client;
  root: string;
  studio: ProjectSkillStudio | null | undefined;
  onSendFeedback?: (prompt: string) => void;
  onOpenFile?: OpenFile;
  onOpenGame?: () => void;
  onStudioChanged?: () => void;
}) {
  const toast = useToast();
  const [mode, setMode] = useState<LabMode>("natural");
  const [targetSkill, setTargetSkill] = useState<string>();
  const [resetting, setResetting] = useState(false);
  const [savingCase, setSavingCase] = useState(false);
  const [addingCase, setAddingCase] = useState(false);
  const [draftPrompt, setDraftPrompt] = useState<{ text: string; at: number }>();

  // Keep Candidate and Baseline runs alive side-by-side so toggling A/B never loses either result.
  const candidateChat = useChat(client, root, { fresh: true, panel: SKILL_LAB_PANEL });
  const baselineChat = useChat(client, root, { fresh: true, panel: SKILL_LAB_BASELINE_PANEL });
  const activeChat = mode === "baseline" ? baselineChat : candidateChat;
  const candidateStructure = useSyncExternalStore(candidateChat.itemsStore.subscribeStructure, candidateChat.itemsStore.getStructureSnapshot);
  const baselineStructure = useSyncExternalStore(baselineChat.itemsStore.subscribeStructure, baselineChat.itemsStore.getStructureSnapshot);
  const activeStructure = mode === "baseline" ? baselineStructure : candidateStructure;

  const skillNames = useMemo(() => studio?.skills.map((skill) => skill.name) ?? [], [studio]);
  const directSkill = (targetSkill && skillNames.includes(targetSkill) ? targetSkill : skillNames[0]) ?? "";
  const cases = studio?.labCases ?? [];
  const candidateVerdict = useMemo(
    () => detectTurnTrigger(candidateChat.itemsStore.getSnapshot(), skillNames, candidateChat.status),
    [candidateChat.itemsStore, candidateStructure, candidateChat.status, skillNames],
  );
  const baselineVerdict = useMemo(
    () => detectTurnTrigger(baselineChat.itemsStore.getSnapshot(), skillNames, baselineChat.status),
    [baselineChat.itemsStore, baselineStructure, baselineChat.status, skillNames],
  );
  const verdict = mode === "baseline" ? baselineVerdict : candidateVerdict;

  const saveCases = async (next: SkillLabCase[]): Promise<boolean> => {
    setSavingCase(true);
    try {
      await client.run("skill_lab", { action: "save", cases: next });
      onStudioChanged?.();
      return true;
    } catch (cause) {
      toast({ title: failure(cause), tone: "danger" });
      return false;
    } finally {
      setSavingCase(false);
    }
  };

  const resetSandbox = async () => {
    setResetting(true);
    try {
      await client.run("skill_lab", { action: "reset" });
      candidateChat.startNew();
      baselineChat.startNew();
      onStudioChanged?.();
      toast({ title: t("skillLab.sandboxReset") });
    } catch (cause) {
      toast({ title: failure(cause), tone: "danger" });
    } finally {
      setResetting(false);
    }
  };

  const runCase = async (testCase: SkillLabCase, asBaseline = false) => {
    const nextMode: LabMode = asBaseline ? "baseline" : testCase.mode;
    setMode(nextMode);
    const chat = nextMode === "baseline" ? baselineChat : candidateChat;
    chat.startNew();
    const skillToMention = testCase.skill && skillNames.includes(testCase.skill) ? testCase.skill : directSkill;
    const text =
      nextMode === "direct" && skillToMention && !testCase.prompt.includes(`@${skillToMention}`)
        ? `@${skillToMention} ${testCase.prompt}`
        : testCase.prompt;
    await chat.send(text).catch(() => {});
  };

  const saveLastPromptAsCase = async () => {
    if (!verdict?.prompt.trim()) return;
    const cleaned = verdict.prompt.replace(/^@[a-z0-9-]+\s+/, "").trim();
    if (!cleaned || cases.some((each) => each.prompt === cleaned && each.mode === (mode === "direct" ? "direct" : "natural"))) return;
    const nextCase: SkillLabCase = {
      id: `c${Date.now().toString(36)}`,
      prompt: cleaned,
      mode: mode === "direct" ? "direct" : "natural",
      ...(mode === "direct" && directSkill ? { skill: directSkill } : {}),
    };
    if (await saveCases([...cases, nextCase])) toast({ title: t("skillLab.caseSaved") });
  };

  const deleteCase = (id: string) => void saveCases(cases.filter((each) => each.id !== id));

  const sendFeedback = () => {
    if (!onSendFeedback || !verdict) return;
    const cleanedPrompt = verdict.prompt.replace(/^@[a-z0-9-]+\s+/, "").trim();
    const matchedCase = cases.find((each) => each.prompt.trim() === cleanedPrompt || each.prompt.trim() === verdict.prompt.trim());
    const modeLabel =
      mode === "baseline"
        ? t("skillLab.feedbackModeBaseline")
        : mode === "direct"
          ? t("skillLab.feedbackModeDirect", { name: directSkill })
          : t("skillLab.feedbackModeNatural");
    const statusLine =
      mode === "baseline"
        ? t("skillLab.feedbackStatusBaseline")
        : verdict.triggered.length
          ? t("skillLab.feedbackStatusHit", { names: verdict.triggered.join(", ") })
          : t("skillLab.feedbackStatusMiss");
    const suggestion =
      mode === "natural" && !verdict.triggered.length
        ? t("skillLab.feedbackSuggestTrigger")
        : t("skillLab.feedbackSuggestRefine");
    const quote = (text: string) => `> ${text.replace(/\n/g, "\n> ")}`;
    const counterpart = mode === "baseline" ? candidateVerdict : baselineVerdict;
    const counterpartLabel = mode === "baseline" ? t("skillLab.feedbackCandidateExcerpt") : t("skillLab.feedbackBaselineExcerpt");
    const lines = [
      t("skillLab.feedbackHeader", { mode: modeLabel }),
      t("skillLab.feedbackPrompt", { prompt: verdict.prompt }),
      ...(matchedCase?.note ? [t("skillLab.feedbackExpected", { note: matchedCase.note })] : []),
      t("skillLab.feedbackVerdict", { status: statusLine }),
      ...(verdict.replySummary ? [t("skillLab.feedbackExcerpt"), quote(verdict.replySummary)] : []),
      ...(counterpart?.finished && counterpart.replySummary ? [counterpartLabel, quote(counterpart.replySummary)] : []),
      "",
      suggestion,
    ];
    onSendFeedback(lines.join("\n"));
  };

  const switchMode = (next: LabMode) => {
    setMode(next);
    if (next === "direct" && directSkill && !candidateChat.itemsStore.getSnapshot().length) {
      setDraftPrompt({ text: `@${directSkill} `, at: Date.now() });
    }
  };

  const chatInput = (
    <ChatInput
      state={activeChat}
      asks={{
        dropDocument: () => {},
        style: 0,
        ...(draftPrompt ? { draft: draftPrompt } : {}),
      }}
    />
  );

  return (
    <div className="skill-lab">
      <header className="skill-lab-bar">
        <div className="skill-lab-controls">
          <SegmentedControl<LabMode>
            size="sm"
            label={t("skillLab.modeLabel")}
            value={mode}
            onChange={switchMode}
            options={[
              { value: "natural", label: t("skillLab.modeNatural") },
              { value: "direct", label: t("skillLab.modeDirect") },
              { value: "baseline", label: t("skillLab.modeBaseline") },
            ]}
          />
          {mode === "direct" && skillNames.length > 1 ? (
            <div className="skill-lab-skill-pick">
              {skillNames.map((name) => (
                <button
                  key={name}
                  type="button"
                  className={`skill-builder-pill${directSkill === name ? " is-active" : ""}`}
                  onClick={() => {
                    setTargetSkill(name);
                    setDraftPrompt({ text: `@${name} `, at: Date.now() });
                  }}
                >
                  @{name}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="skill-lab-actions">
          {studio?.sandbox.hasGame && onOpenGame ? (
            <Button size="sm" variant="ghost" icon={<Gamepad2 size="sm" />} onClick={onOpenGame}>
              {t("skillLab.openGame")}
            </Button>
          ) : null}
          <IconButton
            size="sm"
            label={t("skillLab.addCase")}
            disabled={savingCase}
            onClick={() => setAddingCase(true)}
          >
            <Plus size="sm" />
          </IconButton>
          <IconButton
            size="sm"
            label={t("skillLab.newRun")}
            disabled={!activeChat.current}
            onClick={() => activeChat.startNew()}
          >
            <MessageSquarePlus size="sm" />
          </IconButton>
          <IconButton
            size="sm"
            label={t("skillLab.resetSandbox")}
            disabled={resetting}
            onClick={() => void resetSandbox()}
          >
            {resetting ? <Spinner size="sm" /> : <RotateCcw size="sm" />}
          </IconButton>
        </div>
      </header>

      {!activeStructure.length || cases.length > 0 ? (
        <div className="skill-lab-meta">
          {!activeStructure.length ? (
            <p className="skill-lab-mode-note">
              {mode === "natural"
                ? t("skillLab.modeNaturalHint")
                : mode === "direct"
                  ? t("skillLab.modeDirectHint", { name: directSkill || "skill" })
                  : t("skillLab.modeBaselineHint")}
            </p>
          ) : null}

          {cases.length > 0 ? (
            <div className="skill-lab-cases" aria-label={t("skillLab.savedCases")}>
              <span className="skill-lab-cases-label">{t("skillLab.savedCases")}</span>
              <div className="skill-lab-case-list">
                {cases.map((each) => (
                  <div key={each.id} className="skill-lab-case-chip">
                    <button
                      type="button"
                      className="skill-lab-case-run"
                      disabled={activeChat.status === "working" || activeChat.status === "waiting"}
                      title={each.prompt}
                      onClick={() => void runCase(each, mode === "baseline")}
                    >
                      <Play size="xs" aria-hidden="true" />
                      <span className="skill-lab-case-mode">{each.mode === "direct" ? "@" : "A"}</span>
                      <span className="skill-lab-case-text">{each.prompt}</span>
                    </button>
                    <button
                      type="button"
                      className="skill-lab-case-del"
                      aria-label={t("common.delete")}
                      disabled={savingCase}
                      onClick={() => deleteCase(each.id)}
                    >
                      <Trash2 size="xs" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {verdict ? (
        <div
          className={`skill-lab-verdict${
            mode === "baseline"
              ? " is-baseline"
              : verdict.working
                ? " is-running"
                : verdict.triggered.length
                  ? " is-hit"
                  : verdict.errored
                    ? " is-error"
                    : " is-miss"
          }`}
          role={verdict.errored ? "alert" : "status"}
        >
          <span className="skill-lab-verdict-text">
            {mode === "baseline" ? (
              <>
                <Check size="sm" aria-hidden="true" />
                <span>{t("skillLab.verdictBaseline")}</span>
              </>
            ) : verdict.working ? (
              <>
                <Spinner size="sm" />
                <span>{t("skillLab.verdictRunning")}</span>
              </>
            ) : verdict.triggered.length ? (
              <>
                <CircleCheck size="sm" aria-hidden="true" />
                <span>{t("skillLab.verdictHit", { names: verdict.triggered.join(", ") })}</span>
              </>
            ) : verdict.errored ? (
              <>
                <DangerCircle size="sm" aria-hidden="true" />
                <span>{t("skillLab.verdictError")}</span>
              </>
            ) : (
              <>
                <TriangleAlert size="sm" aria-hidden="true" />
                <span>{mode === "natural" ? t("skillLab.verdictMissNatural") : t("skillLab.verdictMissDirect")}</span>
              </>
            )}
          </span>
          <div className="skill-lab-verdict-actions">
            {verdict.finished ? (
              <Button size="sm" variant="ghost" icon={<Diskette size="sm" />} disabled={savingCase} onClick={() => void saveLastPromptAsCase()}>
                {t("skillLab.saveCase")}
              </Button>
            ) : null}
            {verdict.finished && onSendFeedback ? (
              <Button size="sm" variant="secondary" icon={<ArrowLeft size="sm" />} onClick={sendFeedback}>
                {t("skillLab.sendFeedback")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="skill-lab-chat">
        <ChatPane state={activeChat} input={chatInput} onOpenFile={onOpenFile} />
      </div>

      {addingCase ? (
        <AddLabCaseDialog
          defaultMode={mode === "direct" ? "direct" : "natural"}
          saving={savingCase}
          onAdd={async (entry) => {
            if (await saveCases([...cases, entry])) setAddingCase(false);
          }}
          onClose={() => {
            if (!savingCase) setAddingCase(false);
          }}
        />
      ) : null}
    </div>
  );
}

function AddLabCaseDialog({
  defaultMode,
  saving,
  onAdd,
  onClose,
}: {
  defaultMode: "natural" | "direct";
  saving: boolean;
  onAdd: (entry: SkillLabCase) => Promise<void>;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [caseMode, setCaseMode] = useState<"natural" | "direct">(defaultMode);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string>();

  const submit = () => {
    if (saving) return;
    const trimmed = prompt.trim();
    if (!trimmed) {
      setError(t("skillLab.casePromptRequired"));
      return;
    }
    setError(undefined);
    void onAdd({
      id: `c${Date.now().toString(36)}`,
      prompt: trimmed,
      mode: caseMode,
      ...(note.trim() ? { note: note.trim() } : {}),
    });
  };

  return (
    <Dialog
      open
      size="sm"
      title={t("skillLab.addCaseTitle")}
      description={t("skillLab.addCaseHint")}
      onClose={() => !saving && onClose()}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form="skill-lab-add-case" disabled={saving || !prompt.trim()} icon={saving ? <Spinner size="xs" /> : undefined}>
            {t("skillLab.saveCase")}
          </Button>
        </>
      }
    >
      <form
        id="skill-lab-add-case"
        className="skill-builder-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field label={t("skillLab.modeLabel")}>
          {() => (
            <SegmentedControl<"natural" | "direct">
              size="sm"
              label={t("skillLab.modeLabel")}
              value={caseMode}
              onChange={setCaseMode}
              options={[
                { value: "natural", label: t("skillLab.modeNatural"), disabled: saving },
                { value: "direct", label: t("skillLab.modeDirect"), disabled: saving },
              ]}
            />
          )}
        </Field>
        <Field label={t("skillLab.casePromptLabel")}>
          {(props) => <Textarea {...props} rows={3} autoFocus disabled={saving} value={prompt} placeholder={t("skillLab.casePromptPlaceholder")} onChange={(event) => setPrompt(event.target.value)} />}
        </Field>
        <Field label={t("skillLab.caseNoteLabel")}>
          {(props) => <Input {...props} disabled={saving} value={note} placeholder={t("skillLab.caseNotePlaceholder")} onChange={(event) => setNote(event.target.value)} />}
        </Field>
        {error ? <Alert tone="danger" title={error} /> : null}
      </form>
    </Dialog>
  );
}
