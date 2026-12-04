import { useEffect, useState, type ReactNode } from "react";
import type { GitHubAccountView } from "../shared/plugin-setup.js";
import type { InstalledSkill, PublishSkillsResult } from "../shared/skills.js";
import { publishSkillsToGitHub, readGitHubAccount, signInToGitHub, signOutOfGitHub, type SkillTarget } from "./api.js";
import { skillDisplayName } from "./composer-mentions.js";
import { ExternalLinkFallback, useExternalLink } from "./external-link.js";
import { t } from "./i18n.js";
import { CircleCheck, ExternalLink, Spinner } from "./icons.js";
import { blobBase64 } from "./page-capture.js";
import { PluginFilePicker } from "./plugin-file-picker.js";
import { Alert, Avatar, Button, Checkbox, Dialog, Field, Input, Textarea } from "./ui/index.js";

/**
 * Publishes the person's own Skills to Discover from their GitHub account: one
 * Skill as `<login>/<name>`, or several as a collection in a repository they
 * name. Signing in is the Plugin Builder's.
 */
export function SkillPublishDialog({ skill, choices, target, onClose }: {
  skill: InstalledSkill;
  /** The person's own Skills where this one is, which can go with it. */
  choices: InstalledSkill[];
  target: SkillTarget;
  onClose: () => void;
}): ReactNode {
  const [account, setAccount] = useState<GitHubAccountView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [published, setPublished] = useState<PublishSkillsResult>();
  const [chosen, setChosen] = useState<string[]>([skill.name]);
  const [repository, setRepository] = useState("skills");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [cover, setCover] = useState<File>();
  const link = useExternalLink();
  const waiting = Boolean(account?.signIn);
  const login = account?.login;
  const many = chosen.length > 1;
  const name = many ? repository.trim() : chosen[0]!;
  useEffect(() => {
    void readGitHubAccount().then(setAccount, (cause: unknown) => setError(message(cause)));
  }, []);
  // GitHub tells the daemon when the person entered the code; until then, ask again.
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => void readGitHubAccount().then(setAccount).catch(() => {}), 2000);
    return () => window.clearInterval(timer);
  }, [waiting]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  const openGitHub = (signIn: NonNullable<GitHubAccountView["signIn"]>) => {
    void navigator.clipboard?.writeText(signIn.userCode).catch(() => {});
    void link.open(signIn.verificationUri);
  };
  const toggle = (each: string, on: boolean) => setChosen((now) => on ? [...now, each] : now.filter((other) => other !== each));
  const ready = chosen.length > 0 && (!many || (/^[A-Za-z0-9._-]+$/.test(name) && title.trim().length > 0));

  const footer = published ? <>
    {published.release ? <Button icon={<ExternalLink size="sm" />} onClick={() => void link.open(published.release!)}>{t("skillPublish.openRelease")}</Button> : null}
    <Button variant="primary" onClick={onClose}>{t("common.done")}</Button>
  </> : <>
    <Button disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
    {login ? <Button variant="primary" disabled={busy || !ready} icon={busy ? <Spinner size="sm" /> : undefined}
      onClick={() => void run(async () => setPublished(await publishSkillsToGitHub(target, many ? {
        names: chosen, repository: name, title: title.trim(), description: description.trim(), ...(cover ? { cover: await blobBase64(cover) } : {}),
      } : { names: chosen })))}>
      {busy ? t("skillPublish.publishing") : t("skillPublish.publish")}</Button>
      : account?.signIn ? <Button variant="primary" icon={<ExternalLink size="sm" />} onClick={() => openGitHub(account.signIn!)}>{t("pluginBuilder.publish.openGitHub")}</Button>
      : account ? <Button variant="primary" disabled={busy} onClick={() => void run(async () => {
        const next = await signInToGitHub();
        setAccount(next);
        if (next.signIn) openGitHub(next.signIn);
      })}>{t("pluginBuilder.publish.signIn")}</Button> : null}
  </>;

  return <Dialog open title={t("skillPublish.title")} onClose={() => { if (!busy) onClose(); }} footer={footer}>
    <div className="plugin-publish skill-publish">
      {published ? <div className="plugin-publish-done">
        <CircleCheck size="lg" className="skill-publish-done-icon" />
        <strong>{published.unchanged ? t("skillPublish.unchanged") : t("skillPublish.published", { name: many ? title.trim() : skillDisplayName(chosen[0]!) })}</strong>
        <p>{published.unchanged ? t("skillPublish.unchangedHint", { id: published.id }) : t("skillPublish.publishedHint", { id: published.id })}</p>
      </div> : !account ? (error ? null : <p role="status" className="plugin-publish-note"><Spinner size="sm" /></p>)
        : account.signIn ? <div className="plugin-publish-code">
          <p>{t("pluginBuilder.publish.enterCode")}</p>
          <div className="settings-device-code">{account.signIn.userCode}</div>
          <p role="status" className="plugin-publish-note"><Spinner size="sm" /> {t("pluginBuilder.publish.waiting")}</p>
        </div> : login ? <>
          <div className="plugin-publish-account">
            <Avatar name={login} size={28} />
            <span className="plugin-publish-login">{login}</span>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(async () => { await signOutOfGitHub(); setAccount(await readGitHubAccount()); })}>
              {t("pluginBuilder.publish.signOut")}</Button>
          </div>
          {choices.length > 1 ? <fieldset className="skill-publish-skills">
            <legend>{t("skillPublish.skills")}</legend>
            {choices.map((each) => <Checkbox key={each.name} checked={chosen.includes(each.name)} disabled={busy}
              label={skillDisplayName(each.name)} description={`$${each.name}`} onChange={(on) => toggle(each.name, on)} />)}
          </fieldset> : null}
          {many ? <div className="skill-publish-fields">
            <Field label={t("skillPublish.repository")}>
              {(props) => <Input {...props} prefix={`github.com/${login}/`} value={repository} disabled={busy} onChange={(event) => setRepository(event.target.value)} />}
            </Field>
            <Field label={t("skillPublish.collectionTitle")}>
              {(props) => <Input {...props} value={title} disabled={busy} placeholder={t("skillPublish.collectionTitlePlaceholder")} onChange={(event) => setTitle(event.target.value)} />}
            </Field>
            <Field label={t("skillPublish.description")}>
              {(props) => <Textarea {...props} rows={3} value={description} disabled={busy} onChange={(event) => setDescription(event.target.value)} />}
            </Field>
            <PluginFilePicker label={t("skillPublish.cover")} inputLabel={t("skillPublish.cover")} chooseLabel={t("skillPublish.chooseCover")} emptyLabel={t("skillPublish.noCover")}
              file={cover} accept="image/png,image/jpeg,image/webp" disabled={busy} onChange={setCover} />
          </div> : <dl className="plugin-publish-facts">
            <div><dt>{t("skillPublish.repository")}</dt><dd>github.com/{login}/{name}</dd></div>
          </dl>}
          <p className="plugin-publish-note">{t("skillPublish.summary")}</p>
        </> : <div className="plugin-publish-intro">
          <p>{t("skillPublish.signInHint")}</p>
          <p className="plugin-publish-note">{t("pluginBuilder.publish.signInNote")}</p>
        </div>}
      <ExternalLinkFallback url={link.failedUrl} />
      {error ?? account?.error ? <Alert tone="danger" title={error ?? account?.error} /> : null}
    </div>
  </Dialog>;
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
