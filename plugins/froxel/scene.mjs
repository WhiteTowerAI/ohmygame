import { createHash } from "node:crypto";

// Only edit known starter games. Verify the original and every generated line
// before rebuilding a block; never interpret project code as plugin code.
const templates = new Map([
  ["919462767c7e13ceffca87498dd43e05bbb70bf69c90e60257503e22eb2dbd57", "three"],
  ["ef0cfb7858fe1ff68e6f83e57bd1b6e88eae3ea52fb64f5d39f7b5eb4a23e007", "three"],
  ["679d8b36123ea9dd546b640a9636b85d3b0a873aedbebbb238de6780957413d4", "canvas"],
]);
const start = "// Froxel props\n";
const end = "// End Froxel props\n";
const draw = "  drawFroxelProps();\n";
const anchor = "  context.fillRect(0, 0, canvas.width, canvas.height);\n";
const slots = [[-3,0],[3,0],[0,-3],[-3,-3],[3,-3],[0,3],[-3,3],[3,3]];

function build(base, kind, files) {
  if (!files.length) return base;
  const props = files.map((file, i) => [file, ...slots[i]]);
  const header = start + "const froxelProps = " + JSON.stringify(props) + ";\n";
  if (kind === "canvas") {
    return header + `const froxelSprites = froxelProps.map(([file, x, z]) => {
  const image = new Image();
  image.src = file;
  return { image, x, z };
});
function drawFroxelProps() {
  const unit = Math.min(canvas.width, canvas.height) / 12;
  for (const { image, x, z } of froxelSprites) {
    if (image.naturalWidth) context.drawImage(image, canvas.width/2 + (x-1.25)*unit, canvas.height/2 + (z-1.25)*unit, unit*2.5, unit*2.5);
  }
}
` + end + base.replace(anchor, anchor + draw);
  }
  return base + header + `import { GLTFLoader as FroxelLoader } from "three/addons/loaders/GLTFLoader.js";
const froxelLoader = new FroxelLoader();
for (const [file, x, z] of froxelProps) {
  froxelLoader.load(file, ({ scene: prop }) => {
    const bounds = new THREE.Box3().setFromObject(prop);
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    const scale = 2.4 / Math.max(size.x, size.y, size.z);
    prop.scale.setScalar(scale);
    prop.position.set(x - center.x * scale, -bounds.min.y * scale, z - center.z * scale);
    prop.name = file;
    prop.traverse(child => { if (child.isMesh) child.castShadow = child.receiveShadow = true; });
    scene.add(prop);
  });
}
` + end;
}

export async function inspect(host) {
  let original;
  try { original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await host.read("game.js")); }
  catch { return null; }
  const crlf = original.includes("\r\n");
  const source = original.replaceAll("\r\n", "\n");
  let base = source;
  const files = [];
  const from = source.indexOf(start);
  if (from >= 0) {
    const to = source.indexOf(end, from);
    if (to < 0) return null;
    base = (source.slice(0, from) + source.slice(to + end.length)).replace(draw, "");
    for (const match of source.slice(from, to).matchAll(/"((?:assets\/froxel\/)[a-z0-9-]+\.(?:glb|png))"/gi))
      files.push(match[1]);
  }
  const kind = templates.get(createHash("sha256").update(base).digest("hex"));
  if (!kind || files.length > slots.length || build(base, kind, files) !== source) return null;
  return {
    kind, files, full: files.length === slots.length,
    async commit(next) {
      const code = build(base, kind, next);
      if (!Buffer.from(await host.read("game.js")).equals(Buffer.from(original)))
        throw new Error("game.js changed. Placement cancelled.");
      await host.write("game.js", Buffer.from(crlf ? code.replaceAll("\n", "\r\n") : code));
    },
  };
}

export const sceneInfo = {
  name: "scene", summary: "Check Froxel placement support in the current game.",
  scope: "project", risk: "read", input: { type: "object", properties: {} },
  async run(_, host) {
    const target = await inspect(host);
    return { text: target?.kind || "unsupported", data: { kind: target?.kind, count: target?.files.length || 0, full: !!target?.full } };
  },
};

export const undo = {
  name: "undo", summary: "Remove the last Froxel prop from game.js and keep its asset.",
  scope: "project", risk: "write", input: { type: "object", properties: {} },
  async run(_, host) {
    const target = await inspect(host);
    if (!target?.files.length) throw new Error("No removable Froxel placement in this game.");
    await target.commit(target.files.slice(0,-1));
    return { text: target.files.at(-1) };
  },
};
