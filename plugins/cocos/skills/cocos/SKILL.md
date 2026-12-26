---
name: cocos
description: Make a Cocos 4.x game with the npm CLI, build the web preview, and pack OpenPaaS. Use in a project whose package.json creator.version starts with 4., or when asked to make a Cocos CLI game.
---

# Cocos CLI

Use this skill for a Cocos 4.x project built with the npm CLI.

1. Run `omg cocos status`. If the CLI is missing, run `omg cocos prepare`. Prepare downloads `@cocos/cocos-cli` from `https://registry.npmjs.org/` and checks the pinned checksum.
2. If the folder is not a Cocos project yet, run `omg cocos create`. Use `--type 2d` or `--type 3d`.
3. Edit scenes and scripts in the project. Keep `.meta` files. Leave `library/`, `temp/`, and `build/` alone.
4. After a change, rely on preview, or run `omg cocos export` and check `.ohmygame/build/web/index.html`.
5. For OpenPaaS, run `omg cocos auth`, then `omg cocos pack`, then `omg cocos upload`. Upload is a publish action and asks first.
6. A Creator 3.x project is not this plugin. Use `omg cocos-creator` for that.

The plugin signs in and builds OpenPaaS as client `ohmygame`. It does not read or pass access tokens.
