# Web: browser games

Checked December 2026. Fees, versions and store rules change: follow the links before acting on them.

Use this guide to pick a web-capable engine, export for the browser and publish. FOSS means an OSI-approved license; each tool's license is named. Items marked "verify" could not be confirmed from an official page when this guide was written.

## Pick the route

| Situation | Route |
|---|---|
| Web is the main target | Phaser (2D) or three.js / Babylon.js (3D) in TypeScript, built with Vite |
| One codebase for web and desktop | Godot 4 (GDScript), single-threaded web export |
| Wants C# | Not Godot 4 for web. Use a web-native engine, or Godot only for desktop |
| C or C++ | raylib or SDL3 compiled with Emscripten |
| Rust | Bevy compiled to WebAssembly |
| Lua | LOVE through love.js |
| Wants portals and ad revenue | Web-native or Godot single-threaded, under the portal size limits |

Agent rule: web builds are served over HTTP from a folder. Test with a local server, never by opening `index.html` as a file.

## Engines and web limits

| Engine | License | Web path | Main limits |
|---|---|---|---|
| Godot 4 | MIT | Editor export preset "Web", or `godot --headless --export-release "Web" build/web/index.html` | Large download (engine is several MB). Threads need special headers (below). No C# |
| Phaser | MIT | Web-native (JavaScript, TypeScript) | 2D only; you bundle it yourself |
| PixiJS | MIT | Web-native renderer | Renderer, not a full engine: add your own game structure |
| three.js | MIT | Web-native 3D library | Library, not an editor-based engine |
| Babylon.js | Apache-2.0 | Web-native 3D engine | Larger bundle |
| Excalibur | BSD-2-Clause | Web-native 2D engine in TypeScript | Smaller ecosystem |
| raylib | zlib | Emscripten (`PLATFORM=Web`) | Needs Emscripten setup; no file system; single-thread loop callback |
| SDL3 | zlib | Emscripten: `emcmake cmake` | Same: main loop must yield to the browser |
| Bevy | MIT or Apache-2.0 | `wasm32-unknown-unknown` plus wasm-bindgen | Large wasm files; WebGL2 or WebGPU support varies by browser |
| LOVE | zlib | love.js (community, MIT; targets LOVE 11.5 and pins Emscripten 2.0.0, maintenance unclear) | Older LOVE versions; performance and audio limits |

Links:
- Godot web export: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html
- Phaser: https://phaser.io/ ; PixiJS: https://pixijs.com/ ; three.js: https://threejs.org/docs/ ; Babylon.js: https://doc.babylonjs.com/ ; Excalibur: https://excaliburjs.com/docs/
- raylib web: https://github.com/raysan5/raylib/wiki/Working-for-Web-(HTML5)
- Emscripten: https://emscripten.org/docs/getting_started/downloads.html
- SDL3 on Emscripten: https://wiki.libsdl.org/SDL3/README-emscripten
- Bevy web: https://bevy.org/examples-webgpu/ and the unofficial book https://bevy-cheatbook.github.io/platforms/wasm.html
- wasm-bindgen: https://rustwasm.github.io/wasm-bindgen/
- LOVE web: https://github.com/Davidobot/love.js

### Godot 4 specifics

- Since 4.3, the web export has a single-threaded mode and it is the default. It does not need SharedArrayBuffer or special headers and works on iOS Safari. Source: https://godotengine.org/article/progress-report-web-export-in-4-3/ and the export docs above.
- Thread support is an option on the Web export preset ("Thread Support"). It needs `SharedArrayBuffer`, which browsers only enable on cross-origin isolated pages: the server must send `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.
- Single-threaded export is the docs' preferred default. Use threads only if the game needs them.
- C# projects (Godot 4 .NET) cannot export to web. The docs say so: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html and https://docs.godotengine.org/en/stable/tutorials/scripting/c_sharp/c_sharp_basics.html . A prototype was shown at a conference, with no date. Use GDScript, or another engine, for web.
- Install the web export template first: Editor > Manage Export Templates. Build output: `index.html`, `.js`, `.wasm`, `.pck`.
- Test locally: the docs suggest Godot's `serve.py` (`python serve.py --root .` from the export folder). For a single-threaded build, `python3 -m http.server --directory build/web 8060` also works; it sends no isolation headers, so threaded builds fail on it. Open http://localhost:8060 .
- If you cannot set headers, enabling Progressive Web App in the export preset uses a service worker to simulate them (needs a secure context).

### Emscripten, raylib and SDL3 basics

1. Install the SDK: `git clone https://github.com/emscripten-core/emsdk && cd emsdk && ./emsdk install latest && ./emsdk activate latest && source ./emsdk_env.sh`.
2. For CMake: `emcmake cmake -S . -B build-web -DCMAKE_BUILD_TYPE=Release -DPLATFORM=Web && cmake --build build-web`.
3. Replace the game's `while` loop with `emscripten_set_main_loop`. Pack assets with `--preload-file assets`.
4. Output: `.html`, `.js`, `.wasm`, `.data`. Rename the HTML to `index.html` for hosting.

## Hosting and headers

| Host | Fee | Custom headers | Notes |
|---|---|---|---|
| itch.io | Free to host | One checkbox for SharedArrayBuffer | Easiest first stop |
| GitHub Pages | Free | No | Use coi-serviceworker if threads are needed |
| Netlify | Free tier | `_headers` file | https://docs.netlify.com/routing/headers/ |
| Cloudflare Pages | Free tier | `_headers` file | https://developers.cloudflare.com/pages/configuration/headers/ |
| Newgrounds | Free | Not applicable | Portal with its own audience |
| Poki, CrazyGames | Free, portal revenue share | Not applicable | Review and SDK required |

Headers file for Netlify or Cloudflare Pages (put `_headers` in the build output root):

```
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
```

Cross-origin isolation blocks third-party iframes, scripts and images that lack CORP or CORS headers. Test ads, analytics and embeds after turning it on.

## Publish: itch.io HTML5

Docs: https://itch.io/docs/creators/html5

1. Export the game so `index.html` is at the root of the folder.
2. Zip the contents, not the parent folder: `cd build/web && zip -r ../game-web.zip .`
3. Create a project at https://itch.io/game/new . Pick "HTML Game" from the Kind Of Game list. Upload the zip (it must contain `index.html`); itch.io marks it as playable in the browser.
4. In Embed options, set the viewport size ("Embed in page") or choose "Click to launch in fullscreen". Turn on Mobile Friendly if the game works on phones.
5. If the Godot export uses threads, enable the experimental SharedArrayBuffer option in the embed settings (it adds the isolation headers; community reports say it is unreliable in some browsers, so prefer single-threaded). Not covered by the HTML5 docs page: https://itch.io/t/2025776/experimental-sharedarraybuffer-support
6. Or push with butler: `butler push build/web youruser/yourgame:html5` ( https://itch.io/docs/butler/pushing.html ).
7. Stay under itch.io's limits: at most 1,000 files after extraction, 240-character paths, 500 MB total and 200 MB per file ( https://itch.io/docs/creators/html5 ).
8. Preview the upload on itch.io, then change visibility to Public.

## Publish: GitHub Pages

Docs: https://docs.github.com/en/pages

1. Put the built files in a branch or a `docs/` folder, or deploy with GitHub Actions (`actions/upload-pages-artifact` and `actions/deploy-pages`).
2. Repository Settings > Pages: choose the source.
3. The site appears at `https://<user>.github.io/<repo>/`. Use relative asset paths, because of the repo subpath.
4. Header problem: GitHub Pages cannot set custom response headers, so threaded Godot builds and anything needing SharedArrayBuffer fail.
5. Workaround A: use the single-threaded Godot export (recommended).
6. Workaround B: add `coi-serviceworker.js` (MIT) from https://github.com/gzuidhof/coi-serviceworker and load it first in `index.html`: `<script src="coi-serviceworker.js"></script>`. It reloads the page once to enable isolation. Godot has a ready variant: https://github.com/nisovin/godot-coi-serviceworker . Does not work on first visit in some private modes.
7. Workaround C: host elsewhere (Netlify, Cloudflare Pages) with real headers.

## Publish: Netlify or Cloudflare Pages

1. Connect the repository or upload the build folder: https://docs.netlify.com/site-deploys/create-deploys/ ; https://developers.cloudflare.com/pages/get-started/
2. Add the `_headers` file above (Cloudflare syntax: https://developers.cloudflare.com/pages/configuration/headers/ ).
3. Set `Content-Type: application/wasm` for `.wasm` if the host guesses it wrong.

## Publish: Newgrounds

Docs: https://www.newgrounds.com/wiki/creator-resources/html5-support

1. Create an account and open the project system: https://www.newgrounds.com/projects/games
2. Upload a zip with `index.html` at the root; set the display size.
3. Fill in the title, description, tags and age rating. Read the wiki page above for review rules (unverified here).
4. Optional: the Newgrounds.io API for medals and scoreboards ( https://www.newgrounds.io/ ).

## Publish: Poki and CrazyGames

Portals show your game inside their site, serve ads and share revenue. Both require their SDK and a review. Rules change often: check the official pages.

| Portal | Start | Needs |
|---|---|---|
| Poki | https://developers.poki.com/ and https://developers.poki.com/guide/sdk-html5 | SDK calls `gameplayStart()`, `gameplayStop()` and `commercialBreak()` (pause game and audio around ads); the free Poki Inspector checks a game against Poki's requirements. Size limits: read Poki's pages |
| CrazyGames | https://docs.crazygames.com/ | Basic launch: SDK optional, no monetization, initial download 50 MB or less. Full launch requires the SDK; total size 250 MB or less (50 MB without SDK), 1,500 files or fewer. Details: https://docs.crazygames.com/requirements/intro/ |

Steps:
1. Read the requirements pages above before building anything portal-specific.
2. Make the game load fast, with no external links, no own ads and no own login.
3. Wrap the SDK behind an interface in the game so the build can run without it (`PortalSdk.gameplayStart()` and so on).
4. Test using the portal's inspector or preview tool.
5. Submit the build in the developer portal.
6. If a portal offers an exclusive deal, read its terms before uploading the same build elsewhere.

## PWA install and mobile browser caveats

- PWA: add a `manifest.webmanifest` (name, icons 192 and 512 px, `display: fullscreen`, `start_url`) and a service worker for offline play. Guide: https://web.dev/learn/pwa/ . Godot has a "Progressive Web App" option in the Web export preset.
- Audio unlock: browsers block sound until a user gesture. Start audio after the first tap or click, and show a "Tap to start" screen. Docs: https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay
- iOS Safari: use single-threaded builds, avoid heavy memory (tabs are killed when large), and expect no Fullscreen API on iPhone; use "Add to Home Screen" for a fullscreen look. Lock orientation only inside an installed PWA.
- Touch input: handle pointer events, disable page scroll and zoom on the canvas (`touch-action: none`), and size buttons for fingers.
- Resize: respond to `devicePixelRatio` and viewport changes; mobile browser toolbars change the height.
- Storage: save with IndexedDB or the engine's user data; browsers can clear it. Offer export of saves for important data.
- Test on a real phone through a local network URL or a deployed preview; emulators miss audio and memory problems.

## Order of work

Engine choice: [languages-and-engines.md](languages-and-engines.md). Wrapping a web game for phones: [platform-mobile.md](platform-mobile.md) (Capacitor). Desktop builds and stores: [platform-pc.md](platform-pc.md). Agent setup: [agent-routing.md](agent-routing.md).

1. Build and run locally from a server.
2. Upload to itch.io (private draft) and test on a phone.
3. Publish to the open web (itch.io public, Pages or Netlify).
4. Apply to portals once load time, audio unlock and the SDK wrapper are done.

## References

- Godot web export: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html
- Godot 4.3 web progress report: https://godotengine.org/article/progress-report-web-export-in-4-3/
- itch.io HTML5: https://itch.io/docs/creators/html5
- GitHub Pages: https://docs.github.com/en/pages
- coi-serviceworker: https://github.com/gzuidhof/coi-serviceworker
- Poki developers: https://developers.poki.com/
- CrazyGames docs: https://docs.crazygames.com/
- Newgrounds: https://www.newgrounds.com/wiki/creator-resources/html5-support
- Emscripten: https://emscripten.org/docs/getting_started/downloads.html
