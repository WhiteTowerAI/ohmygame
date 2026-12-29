# A Cocos 4.x game

This project is built with the npm Cocos CLI, not Cocos Creator.

- `omg cocos status` shows the CLI, Node, and whether OpenPaaS is signed in as `ohmygame`.
- `omg cocos prepare` downloads the pinned CLI from public npm when it is missing.
- `omg cocos export` builds `web-mobile` into `.ohmygame/build/web`. Preview, `omg play`, and `omg share publish` run it when the project changed.
- `omg cocos build --platform web-desktop` builds another web target. Output stays in `build/<platform>/`.
- OpenPaaS order is `omg cocos auth`, `omg cocos pack`, then `omg cocos upload`. `pack` runs `build` and then `make`.
- Keep each asset's `.meta` file. Do not edit `library/`, `temp/`, or `build/`.
- Creator 3.x projects belong to the `cocos-creator` plugin.
