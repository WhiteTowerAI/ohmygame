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
