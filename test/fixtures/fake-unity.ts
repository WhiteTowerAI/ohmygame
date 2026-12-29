// A stand-in for the Unity Editor's command line, for the Unity plugin's tests (log lines as Unity 6 prints them):
//   -batchmode -quit           compiles: a .cs file under Assets/ containing BUG is a compile error (exit 1)
//   -batchmode -runTests       writes NUnit results to -testResults: two passed, one failed (exit 2, as Unity does)
//   -batchmode -executeMethod  needs the plugin's build package; writes a small web build to -ohmygameOutput
//   no -batchmode              the Editor: leaves editor-opened in -projectPath
// FAKE_UNITY_LOG names a file each call appends its arguments to; FAKE_UNITY_OPEN answers as when the Editor has the
// project open; FAKE_UNITY_NO_WEBGL as when the WebGL module isn't installed.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (process.env.FAKE_UNITY_LOG) appendFileSync(process.env.FAKE_UNITY_LOG, `${args.join(" ")}\n`);
const after = (flag: string) => args[args.indexOf(flag) + 1]!;
const project = after("-projectPath");

const scripts = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? scripts(path.join(folder, entry.name)) : entry.name.endsWith(".cs") ? [path.join(folder, entry.name)] : []));

if (!args.includes("-batchmode")) {
  writeFileSync(path.join(project, "editor-opened"), "");
  process.exit(0);
}
console.log(`[Licensing::Module] Successfully connected to: "LicenseClient-fake"\nCOMMAND LINE ARGUMENTS:\n${args.join("\n")}`);
if (process.env.FAKE_UNITY_OPEN) {
  console.log("Aborting batchmode due to failure:\nIt looks like another Unity instance is running with this project open.\n\nMultiple Unity instances cannot open the same project.");
  process.exit(1);
}
const broken = scripts(path.join(project, "Assets")).filter((file) => readFileSync(file, "utf8").includes("BUG"));
if (broken.length) {
  for (const file of broken) console.log(`${path.relative(project, file)}(3,1): error CS1002: ; expected`);
  console.log("Scripts have compiler errors.\nExiting without the bug reporter. Application will terminate with return code 1");
  process.exit(1);
}
if (args.includes("-runTests")) {
  if (process.env.FAKE_UNITY_TEST_MODE === "runner-error") {
    writeFileSync(after("-testResults"), '<?xml version="1.0" encoding="utf-8"?>\n<test-run id="2" testcasecount="0" result="Failed" total="0" passed="0" failed="0" inconclusive="0" skipped="0" />\n');
    console.log("Test runner failed before executing test cases.");
    process.exit(2);
  }
  if (process.env.FAKE_UNITY_PLAIN_XML) {
    writeFileSync(
      after("-testResults"),
      `<?xml version="1.0" encoding="utf-8"?>
<test-run id="2" testcasecount="1" result="Failed(Child)" total="1" passed="0" failed="1" inconclusive="0" skipped="0">
  <test-suite type="Assembly" name="Tests.dll">
    <test-case id="1004" name="Throws" fullname="Tests.PlayerTests.Throws" result="Failed(Error)" duration="0.01">
      <output><![CDATA[<message>not the failure</message>]]></output>
      <failure><message xml:space="preserve">Expected &lt;1&gt; &amp; &quot;ok&quot;&#10;<![CDATA[got ]]]]><![CDATA[> &raw]]></message></failure>
    </test-case>
  </test-suite>
</test-run>
`,
    );
    process.exit(2);
  }
  writeFileSync(
    after("-testResults"),
    `<?xml version="1.0" encoding="utf-8"?>
<test-run id="2" testcasecount="3" result="Failed(Child)" total="3" passed="2" failed="1" inconclusive="0" skipped="0">
  <test-suite type="Assembly" name="Tests.dll">
    <test-case id="1001" name="Jumps" fullname="Tests.PlayerTests.Jumps" result="Passed" duration="0.01" />
    <test-case id="1002" name="Runs" fullname="Tests.PlayerTests.Runs" result="Passed" duration="0.01"><output><![CDATA[ran]]></output></test-case>
    <test-case id="1003" name="Lands &amp; stops" fullname="Tests.PlayerTests.Lands &amp; stops" result="Failed" duration="0.02">
      <failure><message><![CDATA[  Expected: 0
  But was:  3
]]></message></failure>
    </test-case>
  </test-suite>
</test-run>
`,
  );
  process.exit(2);
}
if (args.includes("-executeMethod")) {
  if (process.env.FAKE_UNITY_NO_WEBGL) {
    console.log("Build target WebGL is not supported in this Unity Editor.");
    process.exit(1);
  }
  if (!existsSync(path.join(project, "Packages/ai.ohmygame.webbuild/Editor/Builder.cs"))) {
    console.log(`executeMethod class '${after("-executeMethod")}' could not be found.`);
    process.exit(1);
  }
  const output = after("-ohmygameOutput");
  mkdirSync(path.join(output, "Build"), { recursive: true });
  writeFileSync(path.join(output, "index.html"), '<!doctype html><title>Unity game</title><canvas id="unity-canvas"></canvas>\n');
  console.log("OHMYGAME: Succeeded with Assets/Scenes/Main.unity, 0 errors");
  process.exit(0);
}
console.log("Exiting batchmode successfully now!");
