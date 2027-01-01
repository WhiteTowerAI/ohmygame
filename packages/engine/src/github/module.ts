// `omg github login|status|logout|star`: the GitHub account the person publishes their own Skills with (account.ts)
// and one-click starring of WhiteTowerAI/ohmygame.
import { Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import type { EngineModule } from "../core/module.ts";
import { abortError, execProgram, onPath, refreshUserPath } from "../core/process.ts";
import { GitHubAccount, type GitHubAccountView } from "./account.ts";

const REPO = "WhiteTowerAI/ohmygame";
const REPO_URL = `https://github.com/${REPO}`;
const GH_TIMEOUT_MS = 10_000;

const describe = (view: GitHubAccountView) =>
  view.login
    ? `Signed in to GitHub as ${view.login}.`
    : view.signIn
      ? `Enter ${view.signIn.code} at ${view.signIn.url} to sign in to GitHub.`
      : `Not signed in to GitHub${view.problem ? `: ${view.problem}` : ""}.`;

const starFallback = () => ({
  text: `Could not star ${REPO} automatically. Open ${REPO_URL} to star it.`,
  data: { starred: false, url: REPO_URL },
});

export function githubModule(): EngineModule {
  return ({ home, catalog }) => {
    const account = GitHubAccount.for(home);
    catalog.register(
      defineEntry({
        name: "github_login",
        command: ["github", "login"],
        agents: false,
        summary: "Sign in to GitHub, to publish your own Skills",
        description:
          "Gives a code to enter on GitHub's page and waits until it is entered; OhMyGame asks for public repositories only. With --background it returns the code at once and the sign-in finishes in the background (omg github status). The sign-in stays on this computer.",
        risk: "write",
        scope: "global",
        input: Type.Object({ background: Type.Optional(Type.Boolean({ description: "Return the code at once instead of waiting" })) }),
        run: async (input, context) => {
          const signIn = await account.signIn();
          if (input.background) return { text: describe({ signIn }), data: account.view() };
          context.progress(`Enter ${signIn.code} at ${signIn.url}`, { prompt: true });
          await account.settled(context.signal);
          const view = account.view();
          return { text: describe(view), data: view };
        },
      }),
      defineEntry({
        name: "github_status",
        command: ["github", "status"],
        agents: false,
        summary: "Show the GitHub account Skills are published with",
        risk: "read",
        scope: "global",
        input: Type.Object({}),
        run: async () => {
          const view = account.view();
          return { text: describe(view), data: view };
        },
      }),
      defineEntry({
        name: "github_logout",
        command: ["github", "logout"],
        agents: false,
        summary: "Sign out of GitHub on this computer",
        description: "GitHub keeps the app's access until you revoke it in your GitHub settings.",
        risk: "write",
        scope: "global",
        input: Type.Object({}),
        run: async () => {
          account.signOut();
          return { text: "Signed out of GitHub.", data: account.view() };
        },
      }),
      defineEntry({
        name: "github_star",
        command: ["github", "star"],
        agents: false,
        localOnly: true,
        summary: `Star ${REPO} on GitHub`,
        description: `Stars ${REPO} using your signed-in GitHub account or local gh CLI; returns the repository URL to open in a browser when neither is available.`,
        risk: "public",
        scope: "global",
        input: Type.Object({}),
        preview: async () => ({ text: `Stars ${REPO} on GitHub (${REPO_URL}).`, data: { repo: REPO, url: REPO_URL } }),
        run: async (_input, context) => {
          if (context.signal.aborted) throw abortError(context.signal);
          // When OhMyGame holds a GitHub credential record, use only that account rather than silently switching to a different gh CLI login.
          if (account.hasStoredAccount()) {
            try {
              await account.session((github) => github.ok("PUT", `/user/starred/${REPO}`), context.signal);
              return { text: `Starred ${REPO} on GitHub.`, data: { starred: true, via: "oauth", url: REPO_URL } };
            } catch (cause) {
              if (context.signal.aborted) throw cause;
              return starFallback();
            }
          }
          let gh = onPath("gh");
          if (!gh) {
            await refreshUserPath();
            if (context.signal.aborted) throw abortError(context.signal);
            gh = onPath("gh");
          }
          if (!gh) return starFallback();
          try {
            const ran = await execProgram(gh, ["api", "--hostname", "github.com", "-X", "PUT", `user/starred/${REPO}`], {
              timeout: GH_TIMEOUT_MS,
              signal: context.signal,
              env: { ...process.env, GH_PROMPT_DISABLED: "1" },
            });
            if (ran.code === 0) return { text: `Starred ${REPO} on GitHub.`, data: { starred: true, via: "gh", url: REPO_URL } };
          } catch (cause) {
            if (context.signal.aborted) throw cause;
          }
          return starFallback();
        },
      }),
    );
    return { stop: async () => account.stop() };
  };
}
