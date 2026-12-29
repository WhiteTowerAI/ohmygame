// The Unity plugin's entries, as the OhMyGame app's Unity plugin asks its agent to work (skills/unity-game), done
// here instead: the Editor of the project's version (ProjectSettings/ProjectVersion.txt; Unity Hub installs each
// version in its own folder), compile checks and tests in batch mode, the Editor for the person, and the WebGL build
// the preview plays. Unity itself is started by the engine (`host.run`, the "unity" program in omg-plugin.json).
//
// The WebGL build needs code inside the project: an embedded package (Packages/ai.ohmygame.webbuild, an Editor-only
// assembly, so it doesn't mix with the project's own assembly definitions) that the export writes when missing.

const WEB_FOLDER = ".ohmygame/build/web";
const TESTS_FILE = ".ohmygame/build/unity-tests.xml";
const VERSION_FILE = "ProjectSettings/ProjectVersion.txt";
const VERSION = /\b(\d{4}\.\d+\.\d+[abfpx]\d+(?:c\d+)?)\b/;
const PACKAGE = "Packages/ai.ohmygame.webbuild";

const BUILDER = `// Written by OhMyGame's Unity plugin for \`omg unity export\`: builds WebGL into the folder the preview plays.
// Safe to delete; the export writes it again.
using System;
using System.Linq;
using UnityEditor;
using UnityEditor.Build.Reporting;
using UnityEngine;

namespace OhMyGame.WebBuild
{
    public static class Builder
    {
        public static void Run()
        {
            var args = Environment.GetCommandLineArgs();
            var at = Array.IndexOf(args, "-ohmygameOutput");
            var output = at >= 0 && at + 1 < args.Length ? args[at + 1] : "${WEB_FOLDER}";
            var scenes = EditorBuildSettings.scenes
                .Where(scene => scene.enabled && !string.IsNullOrEmpty(scene.path) && AssetDatabase.LoadAssetAtPath<SceneAsset>(scene.path) != null)
                .Select(scene => scene.path)
                .ToArray();
            if (scenes.Length == 0)
                scenes = AssetDatabase.FindAssets("t:Scene", new[] { "Assets" }).Select(AssetDatabase.GUIDToAssetPath).Take(1).ToArray();
            if (scenes.Length == 0)
            {
                Debug.LogError("OHMYGAME: the project has no scene to build");
                EditorApplication.Exit(2);
                return;
            }
            // The preview serves plain files, so no Brotli or gzip; the project's own setting comes back after.
            var compression = PlayerSettings.WebGL.compressionFormat;
            PlayerSettings.WebGL.compressionFormat = WebGLCompressionFormat.Disabled;
            BuildReport report;
            try
            {
                report = BuildPipeline.BuildPlayer(new BuildPlayerOptions { scenes = scenes, locationPathName = output, target = BuildTarget.WebGL, options = BuildOptions.None });
            }
            finally
            {
                PlayerSettings.WebGL.compressionFormat = compression;
            }
            var summary = report.summary;
            Debug.Log($"OHMYGAME: {summary.result} with {string.Join(", ", scenes)}, {summary.totalErrors} errors");
            EditorApplication.Exit(summary.result == BuildResult.Succeeded ? 0 : 1);
        }
    }
}
`;
const PACKAGE_FILES = {
  [`${PACKAGE}/package.json`]: `${JSON.stringify({ name: "ai.ohmygame.webbuild", version: "1.0.0", displayName: "OhMyGame web build", description: "Lets `omg unity export` build WebGL for the OhMyGame preview. Safe to delete; the export writes it again.", unity: "2019.4" }, null, 2)}\n`,
  [`${PACKAGE}/Editor/OhMyGame.WebBuild.Editor.asmdef`]: `${JSON.stringify({ name: "OhMyGame.WebBuild.Editor", includePlatforms: ["Editor"] }, null, 2)}\n`,
  [`${PACKAGE}/Editor/Builder.cs`]: BUILDER,
};

const text = (bytes) => new TextDecoder().decode(bytes);
const ENTITIES = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };
const unescape = (value) =>
  value.replace(/&(?:(lt|gt|quot|apos|amp)|#(\d+)|#x([0-9a-fA-F]+));/g, (raw, named, dec, hex) => {
    if (named) return ENTITIES[named];
    const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex, 16);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
  });

/** The version the project was made with, and the Hub link that installs it. */
async function projectVersion(host) {
  const file = await host.read(VERSION_FILE).then(text, () => undefined);
  const version = file && /^m_EditorVersion:\s*(\S+)/m.exec(file)?.[1];
  if (!version) throw new Error(`This isn't a Unity project: it has no ${VERSION_FILE}. Make one with Unity Hub, or run this in the project's folder.`);
  const revision = /^m_EditorVersionWithRevision:\s*\S+\s*\(([0-9a-f]+)\)/m.exec(file)?.[1];
  return { version, install: revision ? `unityhub://${version}/${revision}` : "https://unity.com/releases/editor/archive" };
}

/** Every Unity Editor found, with its version: from the Hub's folder name, else from asking it. */
async function editors(host) {
  const found = [];
  for (const at of (await host.which("unity", { all: true })) ?? []) {
    let version = at.split(/[\\/]/).map((part) => VERSION.exec(part)?.[1]).find(Boolean);
    if (!version) version = VERSION.exec((await host.run("unity", ["-version"], { at, timeoutMs: 60_000 }).catch(() => ({ output: "" }))).output)?.[1];
    found.push({ at, version });
  }
  return found;
}

/** The Editor of the project's version; another one would upgrade the project, so it's never picked for it. */
async function editorFor(host) {
  const project = await projectVersion(host);
  const found = await editors(host);
  const editor = found.find((each) => each.version === project.version);
  if (editor) return { ...editor, project };
  const have = found.map((each) => each.version ?? each.at);
  throw new Error(
    `This project needs Unity ${project.version}${have.length ? `; this computer has ${have.join(", ")}` : ", and there's no Unity Editor on this computer"}. Install it with Unity Hub: ${project.install}` +
      (have.length ? "\nOpening the project in another version upgrades it; do that in Unity Hub if you mean to." : ""),
  );
}

/** What went wrong that the person has to fix outside the project, said plainly. */
function problem(output, version) {
  if (/another Unity instance is running with this project open|Multiple Unity instances cannot open the same project/i.test(output))
    return "Unity already has this project open. Close the Editor first: a run without a window can't share the project with it.";
  if (/No valid Unity Editor license found|No ULF license found|Unity Editor license (?:is )?not (?:valid|activated)/i.test(output))
    return "Unity has no active license on this computer. Sign in to Unity Hub and add one (Personal is free).";
  if (/WebGL (?:Player |build )?(?:module|support) (?:is )?not (?:loaded|installed)|Build target WebGL is not supported|Switching to WebGL is disabled/i.test(output))
    return `Unity ${version} has no WebGL Build Support. Add it in Unity Hub: Installs › ${version} › Add modules › WebGL Build Support.`;
  return undefined;
}

/** C# compile errors, as file:line:column, once each. */
function compileErrors(output) {
  const errors = [];
  for (const match of output.matchAll(/^(.+?\.cs)\((\d+),(\d+)\): error (\w+): (.+)$/gm)) {
    const error = `${match[1].trim().replaceAll("\\", "/")}:${match[2]}:${match[3]} ${match[4]} ${match[5].trim()}`;
    if (!errors.includes(error)) errors.push(error);
  }
  return errors.slice(0, 40);
}

const tail = (output, lines = 20) => output.trim().split("\n").slice(-lines).join("\n");

/** Runs the project's Editor without a window; what the run says it can't do becomes the error. */
async function batch(host, editor, args, options = {}) {
  const result = await host.run("unity", ["-batchmode", ...(options.graphics ? [] : ["-nographics"]), "-projectPath", host.project, "-logFile", "-", ...args], { at: editor.at, timeoutMs: options.timeoutMs ?? 1_800_000 });
  const stop = problem(result.output, editor.version);
  if (stop) throw new Error(stop);
  return result;
}

/** Writes the build package's files that are missing or differ; unchanged ones keep their time, so nothing reimports. */
async function ensurePackage(host) {
  for (const [file, content] of Object.entries(PACKAGE_FILES)) {
    const current = await host.read(file).then(text, () => undefined);
    if (current !== content) await host.write(file, content);
  }
}

/** The message inside `<failure>`, whether wrapped in CDATA (including split blocks) or XML-escaped text. */
function failureMessage(body) {
  const failure = /<failure\b[^>]*>([\s\S]*?)<\/failure>/.exec(body ?? "")?.[1];
  const raw = failure && /<message\b[^>]*>([\s\S]*?)<\/message>/.exec(failure)?.[1];
  if (!raw) return "";
  return raw
    .split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
    .map((part) => (part.startsWith("<![CDATA[") ? part.slice(9, -3) : unescape(part)))
    .join("")
    .trim();
}

/** NUnit's results: the counts and each failed test with its message. */
function testResults(xml) {
  const run = /<test-run\b([^>]*)>/.exec(xml);
  if (!run) return undefined;
  const attributes = (raw) => Object.fromEntries([...raw.matchAll(/([\w-]+)="([^"]*)"/g)].map((match) => [match[1], unescape(match[2])]));
  const totals = attributes(run[1]);
  const failures = [];
  for (const match of xml.matchAll(/<test-case\b([^>]*?)(?:\/>|>([\s\S]*?)<\/test-case>)/g)) {
    const test = attributes(match[1]);
    if (!/^Failed(?:\(|$)/.test(test.result ?? "")) continue;
    const message = failureMessage(match[2]);
    failures.push({ test: test.fullname ?? test.name, message: message.slice(0, 1000) });
  }
  const count = (name) => Number(totals[name] ?? 0);
  return { total: count("total"), passed: count("passed"), failed: count("failed"), skipped: count("skipped"), failures };
}

export default [
  {
    name: "status",
    summary: "Say which Unity Editor the project needs and which ones this computer has",
    risk: "read",
    async run(_input, host) {
      const found = await editors(host);
      const have = found.length ? found.map((each) => `Unity ${each.version ?? "(version unknown)"}: ${each.at}`).join("\n") : "No Unity Editor on this computer. Install one with Unity Hub (unity.com/download).";
      if (!host.project) return { text: have, data: { editors: found } };
      const project = await projectVersion(host).catch(() => undefined);
      if (!project) return { text: `${have}\nThis folder isn't a Unity project (no ${VERSION_FILE}).`, data: { editors: found } };
      const editor = found.find((each) => each.version === project.version);
      const line = editor ? `The project needs Unity ${project.version}: found.` : `The project needs Unity ${project.version}, which isn't here. Install it with Unity Hub: ${project.install}`;
      return { text: `${line}\n${have}`, data: { needs: project.version, ...(editor ? { editor: editor.at } : { install: project.install }), editors: found } };
    },
  },
  {
    name: "check",
    summary: "Compile the project's scripts without a window and report the C# errors",
    description:
      "Opens the project in its Unity version in batch mode (no window), imports what changed and compiles the scripts, then reports each C# error as file:line:column. Run it after editing scripts. The first run on a project imports every asset and can take minutes. The Editor must be closed: batch mode can't share a project with it. When editing a Unity project: keep each asset's .meta file with it (move and rename both) so references survive; never edit Library/ or Temp/; edit scenes and prefabs (YAML) with care.",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const editor = await editorFor(host);
      host.progress(`Compiling with Unity ${editor.version}`);
      const { exitCode, output } = await batch(host, editor, ["-quit"]);
      const errors = compileErrors(output);
      const head = errors.length ? `${errors.length} compile error${errors.length === 1 ? "" : "s"} (Unity ${editor.version}, exit ${exitCode}):\n${errors.join("\n")}` : exitCode === 0 ? `Compiled with Unity ${editor.version}: no errors.` : `Unity ${editor.version} stopped with exit ${exitCode}:\n${tail(output)}`;
      return { text: head, data: { version: editor.version, exitCode, errors, output: output.slice(-8000) } };
    },
  },
  {
    name: "test",
    summary: "Run the project's Unity tests (Test Framework) without a window",
    description: "Runs the Edit Mode tests (or --platform PlayMode) in the project's Unity version in batch mode and reports what passed and each failure with its message. --filter takes test names or a regular expression, as Unity's -testFilter does. Needs the Test Framework package, which new projects have.",
    risk: "write",
    scope: "project",
    input: {
      type: "object",
      properties: {
        platform: { enum: ["EditMode", "PlayMode"], default: "EditMode" },
        filter: { type: "string", minLength: 1, description: "Only these tests: names separated by ; or a regular expression" },
      },
    },
    async run(input, host) {
      const editor = await editorFor(host);
      const platform = input.platform ?? "EditMode";
      // Emptied first, so an old file isn't read as this run's results.
      await host.write(TESTS_FILE, "");
      host.progress(`Running ${platform} tests with Unity ${editor.version}`);
      const { exitCode, output } = await batch(host, editor, ["-runTests", "-testPlatform", platform, "-testResults", `${host.project}/${TESTS_FILE}`, ...(input.filter ? ["-testFilter", input.filter] : [])]);
      const results = testResults(await host.read(TESTS_FILE).then(text, () => ""));
      if (!results) {
        const errors = compileErrors(output);
        throw new Error(`Unity ${editor.version} ran no tests (exit ${exitCode}).${errors.length ? ` The scripts don't compile:\n${errors.join("\n")}` : `\n${tail(output)}`}`);
      }
      const failedRun = exitCode !== 0 && results.failed === 0 && results.failures.length === 0;
      const head = `${platform}: ${results.passed} passed, ${results.failed} failed${results.skipped ? `, ${results.skipped} skipped` : ""} of ${results.total}${failedRun ? ` (Unity ${editor.version} ${exitCode === null ? "stopped" : `exited ${exitCode}`})` : ""}.`;
      const failures = results.failures.map((failure) => `✗ ${failure.test}${failure.message ? `\n  ${failure.message.split("\n").join("\n  ")}` : ""}`);
      const outputTail = failedRun ? tail(output) : "";
      return { text: [head, ...failures, ...(outputTail ? [outputTail] : [])].join("\n"), data: { version: editor.version, platform, exitCode, ...results } };
    },
  },
  {
    name: "export",
    summary: "Build the WebGL version the preview, omg play and omg share publish use",
    description: `Builds the project's enabled scenes (or its first scene) for WebGL, uncompressed, into ${WEB_FOLDER}/, with the project's Unity version in batch mode. The preview, \`omg play\` and \`omg share publish\` run this by themselves when the project changed. Needs the version's WebGL Build Support module; the first build takes several minutes. Adds ${PACKAGE} (the build script) to the project when it isn't there.`,
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const editor = await editorFor(host);
      await ensurePackage(host);
      host.progress(`Building WebGL with Unity ${editor.version}`);
      const { exitCode, output } = await batch(host, editor, ["-quit", "-buildTarget", "WebGL", "-executeMethod", "OhMyGame.WebBuild.Builder.Run", "-ohmygameOutput", `${host.project}/${WEB_FOLDER}`], { graphics: true, timeoutMs: 1_800_000 });
      const built = await host.read(`${WEB_FOLDER}/index.html`).then(() => true, () => false);
      if (exitCode !== 0 || !built) {
        const errors = compileErrors(output);
        const said = /OHMYGAME: (.+)/.exec(output)?.[1];
        throw new Error(`The WebGL build failed (Unity ${editor.version}, exit ${exitCode}).${said ? ` ${said}.` : ""}\n${errors.length ? errors.join("\n") : tail(output, 30)}`);
      }
      return { text: `Built WebGL with Unity ${editor.version} into ${WEB_FOLDER}/.`, data: { folder: WEB_FOLDER, version: editor.version } };
    },
  },
  {
    name: "open",
    summary: "Open the project in its Unity Editor",
    risk: "write",
    scope: "project",
    async run(_input, host) {
      const editor = await editorFor(host);
      await host.run("unity", ["-projectPath", host.project], { at: editor.at, background: true });
      return `Opened the project in Unity ${editor.version}.`;
    },
  },
];
