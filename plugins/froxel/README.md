# Froxel voxel assets

Install [Froxel](https://github.com/theromis/Froxel) 0.8.1 or later with the
CLI on PATH. In this build of OhMyGame, run `omg plugin add froxel --yes`.
For a custom binary, use `omg plugin program froxel froxel /absolute/path/to/froxel`.

## Project panel

Run `omg plugin star froxel` in a project. Open the project and choose
**+ → Froxel**. Search or step through library models, drag the model to orbit
and scroll to zoom. Arrow keys rotate the focused view. WebGL 2 enables the
interactive view. Other browsers show a static image.

Adjust the sliders and switches on parameterized models. **Defaults** restores
the library values. Choose GLB, VOX or PNG and click **Add to project**.
Use **Copy path** to reference the new asset from the game. Browsing and
changing parameters only create temporary previews.

## Scene placement

In the stock Three.js and Canvas 2D starter games, **Place in scene** updates
`game.js` and saves a new GLB or transparent sprite respectively. It places a
static prop in the next free spot around the center, up to eight. In Three.js
the longest side is scaled to 2.4 units and the bottom rests on the ground.
The props have no collisions. The format buttons only affect **Add to project**.

**Undo last** removes one placement and keeps the asset. Undoing every
placement restores the starter script. The plugin checks the starter and
generated code before each edit. Custom games and changed scripts retain
asset export only. From a project directory:

```sh
omg froxel scene
omg froxel place --model "Lily Pad" --params '{"radius":12}'
omg froxel undo
```

## Command line

From a game project, run:

```sh
omg froxel library
model=$(omg froxel create Frog)
omg froxel preview "$model"
omg froxel export "$model"
```

Use an exact library name. The catalog comes from Froxel's local MCP server.
Each write runs a separate CLI process and returns a new project-relative path
under `assets/froxel/`. Keep the VOX for editing. Preview and export also
accept existing project VOX files and leave the original untouched.
The PNG is for inspection. Load the GLB in your game to place the mesh.

To run the integration test from the OhMyGame checkout:

```sh
FROXEL_BIN=/absolute/path/to/froxel bun run test test/cli.test.ts -t Froxel
```

## Examples in this checkout

- [Two GLB props in the Three.js starter (dark)](../../docs/assets/froxel-three.png)
- [A transparent sprite in the Canvas starter (light)](../../docs/assets/froxel-canvas.png)
