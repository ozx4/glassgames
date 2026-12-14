# Languages and engines

Checked December 2026. Fees, versions and store rules change: follow the links before acting on them.

Use this guide to pick a language and engine, then follow the engine's own docs. FOSS here means an OSI-approved license. Free tools that are not FOSS are labeled "not FOSS". After you pick, open the platform guide for where the game ships: [platform-pc.md](platform-pc.md), [platform-web.md](platform-web.md), [platform-mobile.md](platform-mobile.md) or [platform-console.md](platform-console.md). For agent setup and routes by agent, see [agent-routing.md](agent-routing.md).

## How to read the agent-fit column

- Good: project, scenes and config are plain text; the build and run happen from a CLI; headless tests are possible.
- Mixed: mostly text, but an editor is the normal way to author scenes or assets.
- Poor: key assets are binary and editor-only, or no CLI build.

## Engines and frameworks at a glance

| Tool | Language | License (OSI?) | Exports to | Complete game? | Agent fit |
|---|---|---|---|---|---|
| [Godot](https://godotengine.org) | GDScript, C#, C++ (GDExtension) | MIT (yes) | PC, web, Android, iOS; consoles via a porting company or the Godot Foundation route announced December 2026 ([platform-console.md](platform-console.md)) | Yes: render, input, audio, physics, UI, saves, export | Good: `.tscn`/`.tres`/`.gd` are text; `godot --headless` CLI |
| [MonoGame](https://monogame.net) | C# | MS-PL (yes) | PC, Android, iOS, consoles for approved developers | Framework: you add UI, scene, physics | Good: plain C# and `dotnet` CLI; content pipeline is text-configured |
| [FNA](https://fna-xna.github.io) | C# | MS-PL (yes; some bundled components use other licenses) | PC; Android/iOS via community ports | Framework (XNA 4 API) | Good: plain C# |
| [Stride](https://www.stride3d.net) | C# | MIT (yes) | PC; Android, iOS, Linux and macOS are marked experimental; no first-party console support | Yes, 3D engine with editor | Mixed: YAML-ish assets, editor-heavy |
| [SDL3](https://libsdl.org) | C (use from C++, Rust, Zig, Odin, others) | zlib (yes) | PC, Android, iOS, web (via Emscripten); consoles via private ports | Library: window, input, audio, GPU; you add the rest | Good: code only |
| [raylib](https://www.raylib.com) | C (many bindings) | zlib (yes) | PC, web, Android, Raspberry Pi | Library: 2D/3D, audio, input; no editor | Good: code only |
| [Bevy](https://bevy.org) | Rust | MIT or Apache-2.0 (yes) | PC, web (WASM), Android, iOS | ECS engine, no editor; UI and 3D present, still pre-1.0 | Good: code and text scenes; breaking changes each release (0.20 in Oct 2026) |
| [Fyrox](https://fyrox.rs) | Rust | MIT (yes) | PC, Android, web (iOS is untested) | Yes, with scene editor | Mixed: editor-authored scenes |
| [Macroquad](https://macroquad.rs) | Rust | MIT or Apache-2.0 (yes) | PC, web, Android, iOS | Small 2D-first library | Good: code only |
| [LOVE](https://love2d.org) | Lua | zlib (yes) | PC, Android, iOS; web via community builds | 2D framework: draw, audio, physics (Box2D), input | Good: Lua text; run with `love .` |
| [Defold](https://defold.com) | Lua | Defold License, source available, not OSI | PC, web, Android, iOS, consoles | Yes, with editor | Mixed: text assets, editor-driven; `bob.jar` CLI builds |
| [pygame-ce](https://pyga.me) | Python | LGPL-2.1 (yes) | PC; web via pygbag; mobile is hard | 2D library | Good: code only |
| [Python Arcade](https://api.arcade.academy) | Python | MIT (yes) | PC | 2D library with physics and GUI | Good: code only |
| [Phaser](https://phaser.io) | JS/TS | MIT (yes) | Web; wrap for desktop/mobile | 2D engine: physics, audio, input, scenes | Good: text, npm |
| [PixiJS](https://pixijs.com) | JS/TS | MIT (yes) | Web; wrap for others | Renderer only; add audio, physics, UI yourself | Good |
| [three.js](https://threejs.org) | JS/TS | MIT (yes) | Web; wrap for others | 3D renderer only | Good |
| [Babylon.js](https://www.babylonjs.com) | TS/JS | Apache-2.0 (yes) | Web; wrap for others | 3D engine: physics, audio, GUI included | Good |
| [Excalibur](https://excaliburjs.com) | TS | BSD-2-Clause (yes) | Web; wrap for others | 2D engine | Good |
| [libGDX](https://libgdx.com) | Java/Kotlin | Apache-2.0 (yes) | PC, Android, iOS, web (GWT/TeaVM) | Framework: 2D/3D, audio, input, UI (Scene2D) | Good: Gradle CLI |
| [jMonkeyEngine](https://jmonkeyengine.org) | Java/Kotlin | BSD-3-Clause (yes) | PC, Android, iOS (community) | 3D engine | Mixed: code-first, optional IDE |
| [Ebitengine](https://ebitengine.org) | Go | Apache-2.0 (yes) | PC, web (WASM), Android, iOS, Switch for approved developers | 2D engine | Good: code only, `go run` |
| [HaxeFlixel](https://haxeflixel.com) | Haxe | MIT (yes) | PC, web, mobile | 2D engine | Good |
| [Heaps](https://heaps.io) | Haxe | MIT (yes) | PC, web, mobile; consoles via Haxe targets | 2D/3D framework | Good |
| [O3DE](https://o3de.org) | C++, Lua, Python | Apache-2.0 or MIT (yes) | PC, Android, iOS (limited) | AAA-scale 3D engine | Mixed: heavy, editor-centric, large builds |
| Unity | C# | Proprietary, not FOSS | All major, including consoles | Yes | Mixed: scenes are YAML text but editor-driven |
| Unreal | C++ and Blueprints | Source-available EULA, not FOSS | All major, including consoles | Yes | Poor: Blueprints and `.uasset` are binary |

Sources: each engine's site above; license files in each project's repository. Check the repository `LICENSE` before relying on a row.

## Language by language

### C#

- Pros: large ecosystem; strong tooling; Unity experience transfers; good for 2D and 3D; `dotnet` CLI is agent-friendly.
- Cons: web export is weak outside Blazor-based paths; native AOT on mobile and consoles needs care; garbage collector pauses need attention.
- Engines: Godot (C#), MonoGame, FNA, Stride. Unity is not FOSS.
- Facts to know:
  - .NET 10 is the current LTS (.NET 11 is the newest release, not LTS); .NET 8 left support in November 2026. Source: [.NET support policy](https://dotnet.microsoft.com/platform/support/policy/dotnet-core).
  - Godot 4 cannot export C# projects to the web; the 4.7 docs still say so. A prototype was shown, no date given. Web details: [platform-web.md](platform-web.md). Source: [Godot web export docs](https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html), [Godot forum thread](https://forum.godotengine.org/t/is-there-an-update-on-exporting-c-projects-to-web/128821) and [GodotCon web .NET prototype](https://godotengine.org/article/live-from-godotcon-boston-web-dotnet-prototype/).
  - MonoGame 3.8.5 (July 2026) added Vulkan and DirectX 12 backends; check [MonoGame releases](https://github.com/MonoGame/MonoGame/releases) for 3.8.5.1 and later.
- Multiplayer note: C# with MonoGame and LiteNetLib ([MIT](https://github.com/RevenantX/LiteNetLib)) is the lighter code-first route; C++20 with SDL3 is the heavier alternative.

### C++

- Pros: industry standard for large engines; widest library and middleware support; every console SDK supports it.
- Cons: slow builds; memory-safety bugs; dependency management is painful; hardest for a beginner and for an agent to keep correct without tests.
- Engines: O3DE, SDL3 (library), raylib, Godot via GDExtension. Unreal is not FOSS.
- Facts to know:
  - SDL3 has been stable since January 2025 and the 3.4.x line is current (3.4.18 at last check). SDL_GPU has no WebGPU backend; shader translation is a separate step. Source: [SDL releases](https://github.com/libsdl-org/SDL/releases) and [SDL_GPU docs](https://wiki.libsdl.org/SDL3/CategoryGPU).
  - C++20 is a safe target. C++26's ISO final ballot failed in October 2026 over contracts, and the committee is revising it: do not depend on C++26 features. Source: [Wikipedia: C++26](https://en.wikipedia.org/wiki/C%2B%2B26) and [InfoQ](https://www.infoq.com/news/2026/12/cpp-26-contracts-objections/).
- Use CMake with presets so an agent can build from one command.

### GDScript

- Pros: Python-like; tightly integrated with Godot; fast iteration; hot reload; smallest path to a playable game; exports to web.
- Cons: only works in Godot; slower than compiled languages for heavy simulation; fewer libraries than C# or Python.
- Engine: Godot (MIT). Docs: [GDScript reference](https://docs.godotengine.org/en/stable/tutorials/scripting/gdscript/gdscript_basics.html).
- Agent fit: good. `.gd`, `.tscn`, `.tres` and `project.godot` are text. Run `godot --headless --path . --quit` to check loads, and use the [GUT](https://github.com/bitwes/Gut) or [gdUnit4](https://github.com/MikeSchulze/gdUnit4) test frameworks (both MIT).

### Rust

- Pros: memory safety; fast; `cargo` makes builds and dependencies simple; compiler errors guide an agent well; good for web via WASM.
- Cons: slow compiles; steep learning curve; game ecosystem is young; Bevy changes its API every release; no console route without third-party porting.
- Engines: Bevy, Fyrox, Macroquad, plus SDL3 and raylib bindings.
- Pin exact versions in `Cargo.toml` and read the [Bevy migration guides](https://bevy.org/learn/migration-guides/introduction/) before upgrading.

### Lua

- Pros: tiny and fast to learn; embeds well; LOVE and Defold give quick 2D results; LuaJIT is fast on PC.
- Cons: dynamic typing; few big libraries; large projects get messy; Defold is not OSI.
- Engines: LOVE (zlib), Defold (not OSI), plus Lua scripting inside Godot via community add-ons and O3DE.
- Agent fit: good for LOVE (plain files); mixed for Defold.

### Python

- Pros: most agents write it well; readable; great for learning and prototypes and for tools and data.
- Cons: slow for big simulations; mobile and console are poor; web export (pygbag) is limited; packaging for desktop (PyInstaller) is fiddly.
- Engines: pygame-ce, Python Arcade. Godot has community Python bindings but they are not the normal route.
- Use for: small 2D games, jam entries, teaching.

### JavaScript and TypeScript

- Pros: web is the native target; instant sharing by URL; huge ecosystem; npm and Vite builds are agent-friendly; TypeScript adds types.
- Cons: browser audio and input quirks; performance ceilings in 3D; desktop and mobile need a wrapper (Electron, Tauri, Capacitor), and store review of wrapped games varies.
- Engines: Phaser, PixiJS, three.js, Babylon.js, Excalibur. Only Phaser, Babylon.js and Excalibur include enough pieces to be called complete.
- Source for wrappers: [Tauri](https://tauri.app) (MIT or Apache-2.0), [Capacitor](https://capacitorjs.com) (MIT).

### Java and Kotlin

- Pros: strong Android story; mature; Gradle CLI builds; Kotlin is concise.
- Cons: JVM startup and memory; iOS and web paths are less polished; smaller game community now.
- Engines: libGDX (use with Kotlin via [LibKTX](https://libktx.github.io), also open source), jMonkeyEngine (3D).

### Go

- Pros: simple; fast builds; single binary; easy cross-compiling; garbage collector is fine for most 2D.
- Cons: few engines; no editor; limited 3D; consoles need private work.
- Engine: Ebitengine (Apache-2.0). Docs: [Ebitengine install and platforms](https://ebitengine.org/en/documents/install.html).
- Agent fit: good. Fully text, `go build`, `GOOS=js GOARCH=wasm` for web.

### Haxe

- Pros: compiles to many targets from one codebase; mature 2D tools (HaxeFlixel, Heaps); several shipped commercial games.
- Cons: small community and fewer tutorials; agent knowledge is thinner, so errors are likelier.
- Engines: HaxeFlixel (MIT), Heaps (MIT). Docs: [Haxe](https://haxe.org) (GPL for the compiler and MIT for the standard library; check [license page](https://haxe.org/foundation/open-source.html)).

### Zig, Odin and C (systems tier)

- Pros: no hidden allocation; simple builds; excellent SDL3 and raylib bindings; Odin is the newer language game developers choose (JangaFX ships with it); C has the most stable ABI and widest platform reach.
- Cons: small ecosystems; Zig is pre-1.0 and changes between releases; Odin has compiler maturity caveats and few shipped games; C offers no safety net.
- Engines: SDL3 (zlib), raylib (zlib). Odin ships raylib and SDL vendor packages. Sources: [Odin](https://odin-lang.org) (BSD-3-Clause), [Zig](https://ziglang.org) (MIT).
- Not ready: Jai is a closed, invite-only beta.
- Use only if the person already wants this tier; an agent has less training data here.

### Other languages with a mature FOSS route

- **GDScript-adjacent: C++ via Godot GDExtension.** Native speed inside Godot. See [GDExtension C++ example](https://docs.godotengine.org/en/stable/tutorials/scripting/cpp/gdextension_cpp_example.html).
- **Dart: Flame.** [Flame](https://flame-engine.org) (MIT) with Flutter (BSD-3-Clause) builds 2D games for mobile, web and desktop. Text only, `flutter` CLI.
- **Swift: SpriteKit and friends are not FOSS.** Swift itself is Apache-2.0, but Apple's game frameworks are proprietary. Use only for Apple-only games.
- **Ruby, Nim, others:** [DragonRuby](https://dragonruby.org) is commercial; Nim has raylib bindings. Treat these as hobby routes.

## Market context (for expectation setting)

- About half of Steam releases used Unity: 51% in 2024 and about 49% in 2025. Source: Video Game Insights reports on [vginsights.com](https://vginsights.com).
- GDC 2026 survey: Unreal 42% and Unity 30% as primary engine. Godot is about 5 to 11% depending on the source. Source: [GDC 2026 State of the Game Industry](https://gdconf.com/article/gdc-2026-state-of-the-game-industry-reveals-impact-of-layoffs-generative-ai-and-more/).
- C# is the most common indie language, mostly via Unity.

## Picking one

| The person wants | Recommend | Why |
|---|---|---|
| 2D, fastest to a playable thing | Godot with GDScript | One download, editor plus text files, hot reload |
| 3D, complete engine | Godot (GDScript) for small to mid; Stride (C#) if they know C# | Godot has the larger community; Stride is a full C# 3D engine |
| Web first | Phaser or Excalibur (TypeScript); Babylon.js for 3D | Native to the browser, deploys as static files ([platform-web.md](platform-web.md)) |
| Web later, still 2D | Godot with GDScript | Web export works; do not use Godot C# if web matters |
| Mobile | Godot (GDScript), libGDX (Kotlin) or Flutter with Flame (Dart) | All export to Android and iOS with CLI or editor builds ([platform-mobile.md](platform-mobile.md)) |
| Console later | Godot or MonoGame/FNA with a console porting partner; Unity or Unreal if the budget exists | Console SDKs are under NDA for every engine; see [platform-console.md](platform-console.md) |
| Learning to program | Python with pygame-ce, or LOVE with Lua | Small APIs, instant feedback |
| Multiplayer | Godot with its built-in high-level networking; C# with MonoGame and LiteNetLib if the person prefers C# | Both are code-first; see the multiplayer note under C# |
| Lowest runtime overhead, willing to learn | Rust with Bevy, or C++20 with SDL3 | Fast; slower to start; expect more agent-side testing |
| Old XNA code or C# 2D | MonoGame or FNA | Mature, plain C# |

## Default if they have no preference

- Pick Godot with GDScript: MIT-licensed, no fees or royalties, one editor and CLI, text-based scenes an agent can read and edit, and exports to PC, web and mobile.
- Why: fastest path from idea to a playable build, and the best fit for 2D and small 3D games with a first-time developer.
- Pick something else when: the game must be web-first (use TypeScript: Godot C# cannot export to the web, and C# frameworks have no mature web route), they already know C# or Rust well, or the game needs AAA-scale 3D or console launch dates (Unity or Unreal, not FOSS).
- Record the choice and the reason in the repo's `AGENTS.md` before writing code, and pin the engine version.

## References

- Godot: https://godotengine.org and https://docs.godotengine.org
- Godot C# web status: https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html and https://forum.godotengine.org/t/is-there-an-update-on-exporting-c-projects-to-web/128821
- Bevy releases: https://bevy.org/news/
- Defold license discussion: https://defold.com/2020/05/20/Some-thoughts-on-the-open-source-discussion (check the repository `LICENSE` for current terms)
- MonoGame: https://monogame.net; FNA: https://fna-xna.github.io
- SDL3: https://libsdl.org; SDL_GPU: https://wiki.libsdl.org/SDL3/CategoryGPU
- raylib: https://www.raylib.com; LOVE: https://love2d.org
- Ebitengine: https://ebitengine.org; libGDX: https://libgdx.com
- .NET support policy: https://dotnet.microsoft.com/platform/support/policy/dotnet-core
