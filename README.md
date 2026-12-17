# Time Gal for PC-FX : Web builder

A static page that builds the disc's movie track in the player's browser
from their own copy of **TIMEGAL HD Remaster** (Steam, Windows, app ID
3050490), and hands back the whole disc (`timegal.cue` and its three
`.bin` tracks) as a zip.

The program tracks ship prebuilt in `base/`. The movie track does not:
every movie is decoded from the remaster's `.usm` (VP9 by the browser's
WebCodecs, HCA by clHCA in WebAssembly) and coded by `tgcore.wasm`, the
same C as the host's `build/tgenc` (`../tgcore`), so the page writes the
same bytes `make disc` writes. Each movie is checked against the size and
CRC32 that `make disc` produced (`base/manifest.json`); any difference stops
the build, since the program's integrity tables accept no other track.

## Publishing

From `PC-FX/`:

    make -j4 web           # make disc, tgcore.wasm, web/base/

Then serve `web/` (any static server; it must send `.js` as JavaScript and
may not be opened from `file://`):

    cd web && python3 -m http.server 8765

Files the page needs: `index.html`, `style.css`, `app.js`, `worker.js`,
`zip.js`, `disc.js`, `tgcore.wasm`, and `base/` (`manifest.json`,
`timegal.cue`, `timegal_t01.bin`, `timegal.bin`, `title.bin`). `base/` and
`tgcore.wasm` are build outputs, not in git: stage them again after every
`make disc`, or the page's CRCs will not match.

## Players

Zip the game folder (Steam: Manage, Browse local files), or only its
`TIMEGAL HD Remaster_Data/StreamingAssets`, and drop it on the page. The
page looks for the 193 `.usm` clips and `TimeGalACSheet.acb` anywhere in
the archive and ignores everything else. Stored or Deflate zips, ZIP64
included.

It runs one movie per worker thread; the default is one less than the CPU
count. A current desktop Chrome or Edge is needed (WebCodecs with VP9,
module workers). Firefox's WebCodecs gives VP9 pictures as BGRX (RGB), so
the YUV the encoder needs is lost and the page stops with a message.

## Checks

- `node ../tgcore/tests/wasm_vs_native.mjs CLIP.usm [--chunk 10 --cold]`
  encodes one clip with `tgcore.wasm` under Node (frames from FFmpeg) and
  prints its CRC32, to compare with `build/tgenc`.
- `python3 tests/browser_test.py GAME.zip [base/] [THREADS]` drives the
  page in headless Chromium (Playwright) on a zip and prints its log.
