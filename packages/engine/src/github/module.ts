// `omg github login|status|logout`: the GitHub account the person publishes their own Skills with (account.ts).
import { Type } from "typebox";
import { defineEntry } from "../core/entry.ts";
import type { EngineModule } from "../core/module.ts";
import { GitHubAccount, type GitHubAccountView } from "./account.ts";

const describe = (view: GitHubAccountView) =>
  view.login
    ? `Signed in to GitHub as ${view.login}.`
    : view.signIn
      ? `Enter ${view.signIn.code} at ${view.signIn.url} to sign in to GitHub.`
      : `Not signed in to GitHub${view.problem ? `: ${view.problem}` : ""}.`;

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
    );
    return { stop: async () => account.stop() };
  };
}
