// A stand-in for Blender 5's command line, for the Blender plugin's tests (output as Blender 5.0.1 prints it):
//   --version                                                   prints a version
//   --background <file.blend> --factory-startup --python-exit-code 1 --python-expr <code> -- <out> <animations> <modifiers>
//        writes a GLB to <out> with 3 meshes, 2 materials and, when <animations> is 1, the clips Idle and Walk, and
//        prints the export's result line with 1,240 triangles; a missing file fails as Blender does.
//        FAKE_BLENDER_EMPTY: no meshes. FAKE_BLENDER_HEAVY: 250,000 triangles.
//   --background [file] --factory-startup --python-exit-code 1 --python <script> -- [args]
//        prints "ran <script> with <file|nothing>: <args>"; a script containing "raise" fails with a traceback
// FAKE_BLENDER_LOG names a file each call appends its arguments and BLENDER_USER_RESOURCES to.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_BLENDER_LOG) appendFileSync(process.env.FAKE_BLENDER_LOG, `${args.map((arg) => (arg.includes("\n") ? "<code>" : arg)).join(" ")} | ${process.env.BLENDER_USER_RESOURCES ?? ""}\n`);
const after = (flag: string) => args[args.indexOf(flag) + 1]!;
const rest = args.includes("--") ? args.slice(args.indexOf("--") + 1) : [];
const opened = args[1] && args[1].endsWith(".blend") ? args[1] : undefined;

function glb(json: object): Buffer {
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.write("glTF", 0, "latin1");
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + text.length, 8);
  header.writeUInt32LE(text.length, 12);
  header.write("JSON", 16, "latin1");
  return Buffer.concat([header, text]);
}

console.log("Blender 5.0.1 (hash a3db93c5b259 built 2025-12-16 01:51:40)");
if (args.includes("--version")) {
  console.log("\tbuild date: 2025-12-16");
  process.exit(0);
}
if (opened && !existsSync(opened)) {
  console.log(`Error: Cannot read file "${opened}": No such file or directory`);
  console.log("Blender quit");
  process.exit(1);
}
if (args.includes("--python-expr")) {
  const [out, animations] = rest as [string, string, string];
  const meshes = process.env.FAKE_BLENDER_EMPTY ? [] : [{ name: "Torso" }, { name: "Head" }, { name: "Foot" }];
  writeFileSync(out, glb({ asset: { version: "2.0" }, meshes, materials: [{ name: "Body" }, { name: "Face" }], animations: animations === "1" ? [{ name: "Idle" }, { name: "Walk" }] : [] }));
  console.log(`OMG_RESULT {"triangles": ${process.env.FAKE_BLENDER_HEAVY ? 250000 : 1240}}`);
} else if (args.includes("--python")) {
  const script = after("--python");
  if (readFileSync(script, "utf8").includes("raise")) {
    console.log(`Traceback (most recent call last):\n  File "${script}", line 1\nValueError: no hero`);
    console.log("Blender quit");
    process.exit(1);
  }
  console.log(`ran ${script} with ${opened ?? "nothing"}: ${rest.join(" ")}`);
}
console.log("\nBlender quit");
