// Copied from OhMyGame packages/server/src/game.ts at 375a53f61 by scripts/game-server.ts; don't edit, copy again.
// The room's own commands and the rules compiler live in the SDK, so a hosting player's browser can run them too.
export { checkTickMs, createRoomAdapter, finishMatch, nextTurn, tickMsOf, TURN_SECONDS } from "@ohmygame/game-sdk/rules";
