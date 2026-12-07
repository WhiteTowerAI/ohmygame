# Where this comes from

`src/server/` and `src/games/` are OhMyGame's game service (`packages/server`) and built-in rules (`packages/games`),
copied by `scripts/game-server.ts` from the commit in `SOURCE`. OhMyGame is licensed under the Apache License 2.0.
Shared games play in rooms on OhMyGame's hosted game service, which runs this code; Next runs the same code on this
computer so a game plays the same before and after it is shared. Don't edit the copies: change OhMyGame and copy again.

`src/index.ts` is Next's own: it starts the service for the engine.
