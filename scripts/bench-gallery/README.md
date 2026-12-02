# Project asset gallery benchmark

From the repository root, use Bun and the desktop dependencies described in
[CONTRIBUTING.md](../../CONTRIBUTING.md#start-local-development). The benchmark
needs a graphical session, Electron, ffmpeg-static and prepared plugins.
It creates temporary projects and browser profiles and deletes them on exit.

```sh
bun install --frozen-lockfile
bun run prepare:preinstalled-plugins
bun --conditions=ohmygame-source scripts/bench-gallery/run.mjs . .runtime/gallery-after.json 3
```

To compare with the original gallery, check out commit `7fe2e3ca` in a sibling
directory named `ohmygame-gallery-base` and run those same install and preparation
commands there. From the **current** repository root, use the same driver to
build and exercise the baseline.

```sh
bun --conditions=ohmygame-source scripts/bench-gallery/run.mjs ../ohmygame-gallery-base .runtime/gallery-before.json 3
```

Each round runs the production Assets view against the selected checkout’s real
daemon file handler. It scrolls down and back through 65 workspace images and
18 generated 4096 × 2304 JPEGs, opens an original and checks focus after Escape.
The media fixture checks animated WebP and SVG bytes, the video poster and
playback of the original 1280 × 720 MP4. It opens and plays the same video
again with the daemon’s ffmpeg unavailable.

Compare `bottom` for live Blob URLs, their source bytes and current cache size.
Compare `returned.reads` for cumulative file requests and response bytes.
Visible URLs and the cache can share a Blob, so their byte counts overlap.
`unmounted.urls` checks object URL cleanup. Process RSS, decoded bitmap memory
and GPU memory require separate profiling.
