// "Publish to Discover" on a Skill's page, as OhMyGame's: the person's own Skills go to a public repository of their
// GitHub account (`skill_publish`), one as itself or several as a collection. Signing in is `github_login`.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ConfirmRequired } from "@omg/client";
import { SKILL_CATEGORIES, toggleCategoryChip } from "@omg/protocol";
import { copyText } from "../clipboard.ts";
import type { projectClient } from "../engine.ts";
import { t } from "../i18n.ts";
import { CircleCheck, ExternalLink, Spinner } from "../icons.ts";
import { Alert, Avatar, Button, Checkbox, Dialog, Field, Input, Textarea, useConfirm } from "../ui/index.ts";
import { localizedText } from "./skill-discover.tsx";
import { StarPromptInline } from "./star-cap.tsx";

interface Account {
  login?: string;
  signIn?: { code: string; url: string };
  problem?: string;
}

interface Published {
  id: string;
  repository: string;
  tag?: string;
  release?: string;
  unchanged?: true;
  warning?: string;
}

const failure = (cause: unknown) => (cause as { body?: { message?: string } }).body?.message ?? (cause instanceof Error ? cause.message : String(cause));

const readPicture = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

/** Resolves Discover category options and effective publish categories for one or more chosen Skills. */
export function resolvePublishCategories({
  chosen,
  categoriesBySkill,
  marketCategories,
  customCategories,
}: {
  chosen: readonly string[];
  categoriesBySkill?: Record<string, readonly string[] | undefined>;
  marketCategories?: readonly { id: string; name: Record<string, string> }[];
  /** Explicit user selection after clicking category chips; undefined inherits from chosen Skills' SKILL.md. */
  customCategories?: readonly string[];
}): {
  options: { id: string; name: Record<string, string> }[];
  selected: string[];
  /** Categories to pass to `skill_publish` (omitted when untouched so collection members keep their own tags). */
  override?: string[];
  /** True when at least one valid Discover category covers the published Skill or collection. */
  valid: boolean;
} {
  // Always keep canonical SKILL_CATEGORIES available (with localized market names when loaded) plus any newer market categories.
  const marketById = new Map((marketCategories ?? []).map((each) => [each.id, each]));
  const options: { id: string; name: Record<string, string> }[] = SKILL_CATEGORIES.map((each) => marketById.get(each.id) ?? each);
  const known = new Set(options.map((each) => each.id));
  for (const each of marketCategories ?? []) {
    if (!known.has(each.id)) {
      known.add(each.id);
      options.push(each);
    }
  }
  const inherited: string[] = [];
  const seen = new Set<string>();
  for (const skillName of chosen) {
    for (const id of categoriesBySkill?.[skillName] ?? []) {
      if (!known.has(id) || seen.has(id)) continue;
      seen.add(id);
      inherited.push(id);
    }
  }
  const selected = customCategories ? customCategories.filter((id) => known.has(id)).slice(0, 3) : inherited;
  const valid = selected.length > 0;
  const override = customCategories && selected.length > 0 ? selected : undefined;
  return { options, selected, override, valid };
}

/** `client` is the Skill's project's, for a project's own; `choices` are the person's own Skills beside it. */
export function SkillPublish({
  name,
  project,
  folder,
  initialCollection,
  choices,
  categories,
  categoriesBySkill,
  client,
  onClose,
}: {
  name: string;
  project: boolean;
  folder?: string;
  initialCollection?: { repository?: string; title?: string; description?: string; skills?: string[] };
  choices: string[];
  categories?: { id: string; name: Record<string, string> }[];
  categoriesBySkill?: Record<string, readonly string[] | undefined>;
  client: ReturnType<typeof projectClient>;
  onClose: () => void;
}): ReactNode {
  const [account, setAccount] = useState<Account>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [published, setPublished] = useState<Published>();
  const [chosen, setChosen] = useState<string[]>(() => {
    if (choices.length > 1 && initialCollection?.repository) {
      const remembered = (initialCollection.skills ?? []).filter((each) => choices.includes(each));
      return remembered.length > 1 ? remembered : choices;
    }
    return [name];
  });
  const [customCategories, setCustomCategories] = useState<string[]>();
  const [repository, setRepository] = useState(initialCollection?.repository || "skills");
  const [title, setTitle] = useState(initialCollection?.title || "");
  const [description, setDescription] = useState(initialCollection?.description || "");
  const [cover, setCover] = useState<File>();
  const coverInput = useRef<HTMLInputElement>(null);
  const [confirm, confirmDialog] = useConfirm();
  const login = account?.login;
  const waiting = Boolean(account?.signIn);
  const many = chosen.length > 1;
  const target = many ? repository.trim() : chosen[0]!;
  const sameCollectionRepo = Boolean(
    initialCollection?.repository &&
      initialCollection.repository.trim().toLowerCase() === repository.trim().toLowerCase(),
  );
  const collectionBaseline = initialCollection?.skills?.length ? initialCollection.skills : choices;
  const removedFromCollection =
    many && sameCollectionRepo ? collectionBaseline.filter((each) => !chosen.includes(each)) : [];
  const switchedToStandalone = Boolean(!many && chosen.length === 1 && initialCollection?.repository);
  const resolvedCategories = resolvePublishCategories({
    chosen,
    categoriesBySkill,
    marketCategories: categories,
    customCategories,
  });
  const selectedCategories = resolvedCategories.selected;
  const ready = chosen.length > 0 && resolvedCategories.valid && (!many || (/^[A-Za-z0-9._-]+$/.test(target) && title.trim().length > 0));
  const categoryName = (each: { id: string; name: Record<string, string> }) => localizedText(each.name, each.id);
  const toggleCategory = (id: string) => setCustomCategories(toggleCategoryChip(selectedCategories, id));

  const read = () =>
    client.run("github_status", {}).then((result) => {
      const next = result.data as Account;
      setAccount(next);
      if (next.login) setFailed(undefined);
      return next;
    });
  useEffect(() => {
    read().catch((cause: unknown) => setFailed(failure(cause)));
  }, []);
  // The engine hears from GitHub when the code is entered; until then, ask it again.
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => void read().catch((cause: unknown) => setFailed(failure(cause))), 2000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setFailed(undefined);
    try {
      await action();
    } catch (cause) {
      setFailed(failure(cause));
      if ((cause as { body?: { code?: string } }).body?.code === "auth_required") await read().catch(() => {});
    } finally {
      setBusy(false);
    }
  };
  const openGitHub = (signIn: NonNullable<Account["signIn"]>) => {
    void copyText(signIn.code);
    window.open(signIn.url, "_blank", "noopener");
  };
  const signIn = () =>
    run(async () => {
      const next = (await client.run("github_login", { background: true })).data as Account;
      setAccount(next);
      if (next.signIn) openGitHub(next.signIn);
    });
  const signOut = () =>
    run(async () => {
      await client.run("github_logout", {});
      await read();
    });
  const publish = () =>
    run(async () => {
      const common = {
        ...(cover ? { cover: await readPicture(cover) } : {}),
        ...(resolvedCategories.override?.length ? { categories: resolvedCategories.override } : {}),
      };
      const input = many
        ? { names: chosen, repository: target, title: title.trim(), description: description.trim(), ...common }
        : { names: chosen, ...common };
      const payload = { ...input, ...(folder ? { folder } : {}), ...(project ? { project: true } : {}) };
      if (many) {
        try {
          setPublished((await client.run("skill_publish", payload)).data as Published);
          return;
        } catch (cause) {
          if (!(cause instanceof ConfirmRequired)) throw cause;
          const removing = (cause.confirm.data as { removing?: string[] } | undefined)?.removing ?? [];
          if (
            removing.length &&
            !(await confirm({
              title: t("skillPublish.title"),
              description: t("skillPublish.collectionRemoveWarning", { names: removing.join(", ") }),
              confirmLabel: t("skillPublish.publish"),
              danger: true,
            }))
          ) {
            return;
          }
        }
      }
      setPublished((await client.run("skill_publish", payload, { yes: true })).data as Published);
    });

  const footer = published ? (
    <>
      {published.release ? (
        <Button icon={<ExternalLink size="sm" />} onClick={() => window.open(published.release, "_blank", "noopener")}>
          {t("skillPublish.openRelease")}
        </Button>
      ) : null}
      <Button variant="primary" onClick={onClose}>
        {t("skillPublish.done")}
      </Button>
    </>
  ) : (
    <>
      <Button variant="ghost" disabled={busy} onClick={onClose}>
        {t("common.cancel")}
      </Button>
      {login ? (
        <Button variant="primary" disabled={busy || !ready} icon={busy ? <Spinner size="sm" /> : undefined} onClick={() => void publish()}>
          {busy ? t("skillPublish.publishing") : t("skillPublish.publish")}
        </Button>
      ) : account?.signIn ? (
        <Button variant="primary" icon={<ExternalLink size="sm" />} onClick={() => openGitHub(account.signIn!)}>
          {t("skillPublish.openGitHub")}
        </Button>
      ) : account ? (
        <Button variant="primary" disabled={busy} onClick={() => void signIn()}>
          {t("skillPublish.signIn")}
        </Button>
      ) : null}
    </>
  );

  return (
    <Dialog open size="sm" title={t("skillPublish.title")} onClose={() => !busy && onClose()} footer={footer}>
      <div className="plugin-publish skill-publish">
        {published ? (
          <div className="plugin-publish-done">
            <CircleCheck size="lg" className="skill-publish-done-icon" />
            <strong>
              {published.unchanged
                ? t("skillPublish.unchanged")
                : published.tag
                  ? t("skillPublish.publishedWithTag", { name: many ? title.trim() : chosen[0]!, tag: published.tag })
                  : t("skillPublish.published", { name: many ? title.trim() : chosen[0]! })}
            </strong>
            <p>{published.unchanged ? t("skillPublish.unchangedHint", { id: published.id }) : t("skillPublish.publishedHint", { id: published.id })}</p>
            {published.warning ? <Alert tone="info" title={published.warning} /> : null}
            {!published.unchanged ? <StarPromptInline surface="skill_publish" /> : null}
          </div>
        ) : !account ? (
          failed ? null : (
            <p role="status" className="plugin-publish-note">
              <Spinner size="sm" />
            </p>
          )
        ) : account.signIn ? (
          <div className="plugin-publish-code">
            <p>{t("skillPublish.enterCode")}</p>
            <div className="settings-device-code">{account.signIn.code}</div>
            <p role="status" className="plugin-publish-note">
              <Spinner size="sm" /> {t("skillPublish.waiting")}
            </p>
          </div>
        ) : login ? (
          <>
            <div className="plugin-publish-account">
              <Avatar name={login} size={28} />
              <span className="plugin-publish-login">{login}</span>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void signOut()}>
                {t("skillPublish.signOut")}
              </Button>
            </div>
            {choices.length > 1 ? (
              <fieldset className="skill-publish-skills">
                <legend>{t("skillPublish.skills")}</legend>
                {choices.map((each) => (
                  <Checkbox key={each} checked={chosen.includes(each)} disabled={busy} label={each} onChange={(on) => setChosen((now) => (on ? [...now, each] : now.filter((other) => other !== each)))} />
                ))}
              </fieldset>
            ) : null}
            {many ? (
              <div className="skill-publish-fields">
                <Field label={t("skillPublish.repository")}>{(props) => <Input {...props} prefix={`github.com/${login}/`} value={repository} disabled={busy} onChange={(event) => setRepository(event.target.value)} />}</Field>
                <Field label={t("skillPublish.collectionTitle")}>
                  {(props) => <Input {...props} value={title} disabled={busy} placeholder={t("skillPublish.collectionTitlePlaceholder")} onChange={(event) => setTitle(event.target.value)} />}
                </Field>
                <Field label={t("skillPublish.description")}>{(props) => <Textarea {...props} rows={3} value={description} disabled={busy} onChange={(event) => setDescription(event.target.value)} />}</Field>
              </div>
            ) : (
              <dl className="plugin-publish-facts">
                <div>
                  <dt>{t("skillPublish.repository")}</dt>
                  <dd>
                    github.com/{login}/{target}
                  </dd>
                </div>
              </dl>
            )}
            {removedFromCollection.length > 0 ? (
              <Alert tone="danger" title={t("skillPublish.collectionRemoveWarning", { names: removedFromCollection.join(", ") })} />
            ) : null}
            {switchedToStandalone ? (
              <Alert
                tone="info"
                title={t("skillPublish.standaloneSwitchNote", {
                  repo: `github.com/${login}/${target}`,
                  collection: `github.com/${login}/${initialCollection!.repository}`,
                })}
              />
            ) : null}
            <fieldset className="skill-publish-skills">
              <legend>
                {t("skillPublish.categories")} · {t("skillPublish.categoriesHint")}
              </legend>
              <div className="skills-chips" role="group" aria-label={t("skillPublish.categories")}>
                {resolvedCategories.options.map((each) => (
                  <button
                    key={each.id}
                    type="button"
                    className="skills-chip"
                    aria-pressed={selectedCategories.includes(each.id)}
                    disabled={busy || (!selectedCategories.includes(each.id) && selectedCategories.length >= 3)}
                    onClick={() => toggleCategory(each.id)}
                  >
                    {categoryName(each)}
                  </button>
                ))}
              </div>
            </fieldset>
            <div className="plugin-file-picker">
              <span className="plugin-file-picker-label">{t("skillPublish.cover")}</span>
              <div className="plugin-file-picker-control">
                <button className="plugin-file-picker-button" type="button" disabled={busy} onClick={() => coverInput.current?.click()}>
                  {t("skillPublish.chooseCover")}
                </button>
                <span className={`plugin-file-picker-name${cover ? "" : " is-empty"}`}>{cover?.name ?? t("skillPublish.noCover")}</span>
              </div>
              <input
                ref={coverInput}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(event) => {
                  setCover(event.target.files?.[0]);
                  event.target.value = "";
                }}
              />
            </div>
            <p className="plugin-publish-note">{t("skillPublish.summary")}</p>
          </>
        ) : (
          <div className="plugin-publish-intro">
            <p>{t("skillPublish.signInHint")}</p>
            <p className="plugin-publish-note">{t("skillPublish.signInNote")}</p>
          </div>
        )}
        {(failed ?? account?.problem) ? <Alert tone="danger" title={failed ?? account?.problem} /> : null}
      </div>
      {confirmDialog}
    </Dialog>
  );
}
