---
name: unity-game
description: Edit Unity C# scripts, scenes, prefabs and materials while preserving asset references. Verify changes with the project's Unity Editor, EditMode or PlayMode tests and WebGL preview.
metadata:
  ohmygame-title: Unity Game Development
  ohmygame-title-zh-CN: Unity 游戏开发
  ohmygame-description-zh-CN: 修改 Unity 脚本、场景、预制体和材质，保留资源引用，并通过编译、测试和 WebGL 预览验证改动。
---

# Unity game development

## Identify the project and Editor

Work from the folder containing `Assets/`, `Packages/` and `ProjectSettings/`.
Run `omg unity status` and match `ProjectSettings/ProjectVersion.txt` exactly.
If the Editor is missing, report the Hub install link. For a custom install,
`omg plugin program unity unity <path>` takes the matching Editor executable.
Leave the project's pinned version intact.

If the project is open, use an already connected live Editor integration
for scene inspection, prefab edits and Console feedback when available.
Check which operations it exposes first. This plugin's `check`, `test` and
`export` need exclusive access. Ask the user to save and close the Editor
before those runs. Never remove a lock file or kill an Editor to get access.

## Preserve references

- Move assets in the Editor when possible. Outside it, move or rename each
  asset or folder with its sibling `.meta` file. A copy needs its own GUID.
  If a reference breaks after a move, recover the original metadata from
  version control before reimporting. Leave `Library/` and `Temp/` alone.
- For a missing component, match the scene or prefab's script GUID to the
  script's `.meta` and check compilation before replacing the component.
  Prefer Editor APIs for serialized changes. Keep prefab overrides local to
  the instance unless all instances should change.
- Check the nearest `.asmdef` before moving a script. Follow existing
  assembly references and keep `UnityEditor` dependencies in Editor-only
  assemblies. Check test assembly references separately.
- For pink materials, inspect Graphics and the active Quality level for
  render pipeline overrides. Match shaders to the project's Built-in,
  URP or HDRP setup. Avoid a project-wide pipeline conversion for one asset.

## Verify the change

1. Run `omg unity check` after script changes. Fix the first relevant compiler
   diagnostic and rerun. Check the reported error count even if the call returns.
2. Run `omg unity test` for EditMode or `omg unity test --platform PlayMode`
   for runtime behavior. Narrow a run with `--filter` when useful. Report
   counts and failure messages. Zero matching tests leave the behavior unverified.
3. For browser delivery, check that the intended starting scene is enabled
   and first in the build list. Run `omg unity export` with WebGL Build Support
   installed for this Editor. The plugin writes its Editor helper under
   `Packages/ai.ohmygame.webbuild/` and builds into `.ohmygame/build/web/`.
   Exercise the changed interaction in the browser preview. Check the browser
   console for unsupported native plugins or blocking waits that stall the
   Web player. Report what ran and any remaining blockers.
