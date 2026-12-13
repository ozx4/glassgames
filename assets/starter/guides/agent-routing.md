# Routes for coding agents

Checked December 2026. Fees, versions and store rules change: follow the links before acting on them.

Use this guide to pick a route that suits the person's coding agent and to set up the repo so the agent reads its instructions. Engines and languages: [languages-and-engines.md](languages-and-engines.md). Shipping: [platform-pc.md](platform-pc.md), [platform-web.md](platform-web.md), [platform-mobile.md](platform-mobile.md), [platform-console.md](platform-console.md). "FOSS" here means an OSI-approved license. Free tools that are not FOSS are labeled as such.

## 1. How each agent reads this repo

Rule of thumb: `AGENTS.md` is the shared file. Add the small shim from the table only when the agent does not read it by default.

| Agent | Instruction file it reads | Reads AGENTS.md? | Shim needed |
|---|---|---|---|
| Claude Code | `CLAUDE.md`, or `AGENTS.md` when no `CLAUDE.md` exists | Only if there is no `CLAUDE.md` (needs v2.1.277 or later) | Make `CLAUDE.md` import it: `@AGENTS.md` |
| OpenAI Codex CLI | `AGENTS.override.md`, then `AGENTS.md`, then `project_doc_fallback_filenames`, per directory from repo root down; 32 KiB default cap | Yes | None |
| Gemini CLI (retired for individual accounts on June 18, 2026, in favor of Antigravity CLI; still runs with paid API keys) | `GEMINI.md`; extra names via `context.fileName` in `settings.json` | No by default | `GEMINI.md` with `@./AGENTS.md`, or set `context.fileName` |
| OpenCode | `AGENTS.md`; falls back to `CLAUDE.md` where no `AGENTS.md` exists | Yes | None |
| Google Antigravity (IDE and CLI) | `AGENTS.md` or `GEMINI.md`, `.agents/AGENTS.md`, `.agents/rules/*.md` from the working folder up to the repo root | Yes | None |
| Hermes Agent | First match of `.hermes.md`, `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md`, `.cursorrules` (one file per session) | Yes | None |
| GitHub Copilot | `.github/copilot-instructions.md`, `AGENTS.md` (nearest wins), or a root `CLAUDE.md`/`GEMINI.md` | Yes | None |
| Cursor | `.cursor/rules`; also reads `AGENTS.md` | Yes (listed as compatible on agents.md) | None |

Sources:
- Claude Code: https://code.claude.com/docs/en/memory (section "AGENTS.md").
- Codex: https://learn.chatgpt.com/docs/agent-configuration/agents-md (formerly developers.openai.com/codex/guides/agents-md).
- Gemini CLI: https://geminicli.com/docs/cli/gemini-md/
- OpenCode: https://opencode.ai/docs/rules/
- Antigravity: https://antigravity.google/docs/rules.md and migration notes at https://www.antigravity.google/docs/cli/gcli-migration
- Hermes: https://hermesagent.com/docs/user-guide/features/context-files (the Nous Research docs host redirects here).
- Copilot: https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions
- Cursor: https://agents.md (compatibility list); Cursor's own docs were not checked.

## 2. What each agent can do for a game

| Agent | Shell | MCP | Sees images |
|---|---|---|---|
| Claude Code | Runs shell commands in the project, with permission prompts | Yes: `claude mcp add` | Yes: paste, drag, or give a file path ([workflows](https://code.claude.com/docs/en/common-workflows)) |
| Codex CLI | Runs installed tools; sandbox and approvals via `/permissions`; `codex exec` for scripts | Yes: `codex mcp add <name> -- <command>`, or `[mcp_servers.<name>]` in `~/.codex/config.toml` or `.codex/config.toml` (trusted projects only) ([MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)) | Yes: `codex --image` or paste ([CLI](https://learn.chatgpt.com/docs/codex/cli)) |
| Gemini CLI | `run_shell_command` (`bash -c`; PowerShell on Windows) ([shell](https://geminicli.com/docs/tools/shell/)) | Yes: `mcpServers` in `~/.gemini/settings.json` or `.gemini/settings.json` ([MCP](https://www.geminicli.com/docs/tools/mcp-server)) | Not verified for this guide: test with a screenshot before relying on it |
| OpenCode | Runs shell commands (see docs) | Yes: `mcp.servers` block in the OpenCode config, each with `type` `local` or `remote` ([MCP](https://opencode.ai/docs/mcp-servers)); older versions used a different shape, so check your version | Not verified: depends on the chosen model |
| Antigravity | Terminal tool in IDE and CLI | Yes: `.agents/mcp_config.json` (workspace) or `~/.gemini/config/mcp_config.json` (global) for the CLI | Browser agent takes screenshots; a screenshot is saved as an artifact only when you ask the agent to save it ([screenshots](https://antigravity.google/docs/screenshots)). MCP image results: not verified, test first |
| Hermes Agent | Terminal backends: local, Docker, SSH, Daytona, Modal, Vercel Sandbox | Yes ([docs](https://hermesagent.com/docs)) | Vision listed as a web-control capability; depends on model |
| Copilot and Cursor | IDE-integrated terminal | Yes (both support MCP; see their docs) | Cursor and Copilot chat accept images in the IDE; confirm per plan |

Notes that change the route:
- Agents that see images can check a screenshot of the running game. Agents that cannot need numeric checks instead: scene dumps, test assertions, pixel-hash comparisons.
- A sandboxed agent (Codex default, Hermes Docker) may not have a GPU or display. Prefer routes with headless run modes (section 3).
- Antigravity CLI (`agy`), the successor to Gemini CLI, replaces its inline `settings.json` MCP servers with separate `mcp_config.json` files, and URL keys change to `serverUrl` ([migration](https://www.antigravity.google/docs/cli/gcli-migration)).
- Keep `AGENTS.md` under about 24 KB: Antigravity truncates a rule file past 24,000 bytes, and Codex stops adding files at 32 KiB combined. Put depth in `guides/` and link it.

## 3. What makes a route efficient for an agent

Score a route on these five checks. More ticks means fewer wasted turns.

| Check | Good for agents | Poor for agents |
|---|---|---|
| Text project format | Godot `.tscn`, `.tres`, `.gd`, `project.godot`; code-only frameworks (everything is source) | Unreal `.uasset`/`.umap` (binary); Unity scenes and prefabs are YAML text but large, GUID-linked and awkward to hand-edit; editor-only setup |
| CLI build and run | `godot --headless`, `dotnet build`/`dotnet test`, `cargo build`/`cargo test`, `cmake --build`, `npm run build` | Steps only possible by clicking in an editor |
| Fast reload | Web dev servers with hot reload (Vite), `godot --path .` start in seconds | Long import or shader compile cycles |
| Look at the screen | Headless frame capture or screenshot tool the agent can run | No way to see output except a person describing it |
| Deterministic logic tests | Game rules in plain functions or classes, unit tested without the engine | Logic buried in scene scripts that need the editor to run |

Godot commands to give the agent (source: https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html):
1. `godot --headless --path . --import` imports assets and exits.
2. `godot --headless --path . --script res://tools/check.gd --check-only` parses a script for errors (`--check-only` exists in extended builds only per the docs; confirm with `godot --help`).
3. `godot --path . --quit-after 120 --fixed-fps 60` runs a fixed number of frames.
4. `godot --path . --write-movie out/frames.png --fixed-fps 30 --quit-after 90` writes numbered PNG frames an agent can open as images; the output path resolves against the project folder ([Movie Maker](https://docs.godotengine.org/en/stable/tutorials/animation/creating_movies.html)). The docs show `.avi` examples; confirm `.png` on your version. The Godot docs do not say this works without a display: on a headless machine, run it under a virtual display and confirm.
5. `godot --headless --export-release "<preset>" build/game` exports with a preset defined in `export_presets.cfg`; a relative output path resolves against the project folder.

Rules of thumb:
- Put game rules in engine-free code (a `rules/` folder) and test it with the language's own test runner. For Godot, GDScript test addons such as GUT (MIT) or gdUnit4 (MIT) run from the CLI (GUT 9.x is for Godot 4; pick the release that matches your Godot version): see https://github.com/bitwes/Gut and https://github.com/MikeSchulze/gdUnit4.
- Have the agent run the check command after every change and read the real output before saying it is done.
- Commit often. Text scenes diff cleanly; binary assets do not, so keep them in `assets/` and avoid agent edits there.

## 4. MCP servers and CLIs that help agents

All below are community projects unless marked. An MCP server runs with the agent's permissions: read its README and review what it can do before enabling it.

| Tool | What it adds | License | Status and link |
|---|---|---|---|
| godot-mcp | Launch editor, run project, read debug output, create scenes and nodes; needs Godot and Node 18+; no screenshot tool listed | MIT | Community: https://github.com/Coding-Solo/godot-mcp |
| Beckett | Godot editor-side server (free Lite edition has 50+ tools): screenshot the running game, read live scene tree; a paid Full edition adds more | MIT (per Godot asset library listing) | Community: https://www.godotengine.org/asset-library/asset/5296 |
| GDAI MCP plugin | Editor plugin that takes screenshots of editor and game | **Not FOSS:** proprietary, all rights reserved; its FAQ asks that the plugin not be committed to a public game repo | Community: https://github.com/3ddelano/gdai-mcp-plugin-godot |
| MCP for Unity | Scenes, GameObjects, C# scripts, tests, builds; Unity 2021.3 to 6.x; Python 3.10+ via `uv` | MIT (the server; Unity itself is not FOSS) | Community, not affiliated with Unity: https://github.com/CoplayDev/unity-mcp |
| Unity AI Assistant MCP server | Unity's own MCP server, configured in Project Settings; used with Antigravity in Google's guide | Part of Unity, proprietary | Vendor (Google's guide): https://developer.android.com/games/engines/unity/unity-mcp-antigravity |
| Blender MCP (`mcp-for-blender`, formerly `blender-mcp`) | Agent drives Blender; collects minimal usage data by default, so set `DISABLE_TELEMETRY=true` | GPL-3.0-or-later from v2.4.0 (MIT up to 2.3.4) | Community, not made by Blender: https://github.com/ahujasid/mcp-for-blender |

Other CLIs an agent can use directly, without MCP: `blender --background --python script.py` for scripted asset work, `ffmpeg` to turn a PNG sequence into a GIF, `aseprite --batch` (Aseprite is not FOSS).
Unreal has no FOSS route here: Unreal is source-available under a proprietary license, and its assets are binary.

## 5. Routing table

One default per target. "Default" is the route to use unless the person has a reason not to.

| Target | Dimension | Default route | Why it suits agents |
|---|---|---|---|
| Web | 2D | **Default:** TypeScript + Vite + a code-only 2D framework (Phaser, MIT) | Pure text, `npm` build and test, instant reload, browser screenshots via a headless browser |
| Web | 3D | Three.js (MIT) with TypeScript + Vite | Same toolchain; scenes are code; unit-test game logic without a renderer |
| PC (Windows, macOS, Linux) | 2D | **Default:** Godot 4 + GDScript | Text scenes, full CLI, headless import and export, frame capture |
| PC | 3D | **Default:** Godot 4 + GDScript; Bevy (Rust, MIT or Apache-2.0) if the person knows Rust | Godot has the best text-format and CLI story among FOSS 3D engines; Bevy is code-first and tests well but changes quickly |
| Mobile (Android, iOS) | 2D | **Default:** Godot 4 + GDScript, export presets | One text project; export through CLI. iOS needs a Mac and Apple developer account ([platform-mobile.md](platform-mobile.md)) |
| Mobile | 3D | Godot 4 (keep scenes small) | Same pipeline; test on a real device early |
| Console (later) | Any | Start on Godot or a code-first framework and plan the port separately | Console SDKs are under platform NDAs and not FOSS. Prototype on PC first. See [platform-console.md](platform-console.md) before choosing |

Choose by agent:

| If the person uses | Prefer | Reason |
|---|---|---|
| Claude Code, Codex, OpenCode, Hermes | Godot (CLI + text scenes) or web | All run shell loops well and read `AGENTS.md` (Claude Code needs the shim) |
| Gemini CLI or Antigravity | Web, or Godot with an MCP server that returns screenshots | Antigravity's browser agent shows web games directly; test MCP image support before relying on it |
| Cursor or Copilot (editor-first) | Web (TypeScript) or Godot with code-only scenes | Editor integration is strongest on common languages |
| Any agent, person wants Unity or Unreal | Warn first: Unity is not FOSS; Unreal is source-available; both need editor steps | Add the MIT Unity MCP server only if the person insists |

Language trade-offs: GDScript is the easiest for agents on Godot and has no web-export gap. C# on Godot cannot target web at present ([Godot web export docs](https://docs.godotengine.org/en/stable/tutorials/export/exporting_for_web.html); see [platform-web.md](platform-web.md)). TypeScript is the most-documented language for web games. Rust gives strong test and build output but longer compile times.

## 6. Free asset tools

An agent can drive tools that have a command line or scripting. A person can use any of them by hand.

| Tool | Use | License | Agent-drivable | Link |
|---|---|---|---|---|
| Blender | 3D models, rigs, animation | GPL-2.0-or-later source, distributed as GPL-3.0-or-later; Cycles is Apache-2.0 | Yes: `--background --python` | https://www.blender.org/about/license/ |
| Krita | Painting, textures | GPL (not confirmed from a source here) | Limited: Python scripting | https://docs.krita.org/en/user_manual/python_scripting/introduction_to_python_scripting.html |
| LibreSprite | Pixel art and animation | GPL-2.0 (per its README) | Limited | https://github.com/LibreSprite/LibreSprite |
| Pixelorama | Pixel art, made with Godot | MIT | No | https://github.com/Orama-Interactive/Pixelorama |
| Aseprite | Pixel art | **Not FOSS:** source visible, paid binary | Yes: `--batch` ([CLI](https://www.aseprite.org/docs/cli/)) | https://www.aseprite.org |
| LMMS | Music | GPL-2.0 | No | https://github.com/LMMS/lmms |
| Audacity | Sound editing | GPLv3 (most files GPLv2-or-later) | Limited | https://github.com/audacity/audacity |
| sfxr and jsfxr | Retro sound effects | jsfxr: Unlicense | jsfxr is a JS library an agent can call | https://github.com/chr15m/jsfxr |
| Tiled | Tile maps, saves text (TMX/JSON) | GPL-2.0 plus Apache-2.0 and BSD parts (repo has all three license files) | Yes: files are text | https://www.mapeditor.org |
| LDtk | Level editor, saves JSON | MIT | Yes: files are JSON | https://ldtk.io |

Licenses were read from each project's repository page where linked; Krita's and Blender's file-level details were not. Read the LICENSE before shipping an asset made with a tool. Content you make with a tool is usually yours; assets you download carry their own license (prefer CC0).

## References

- AGENTS.md open format: https://agents.md
- Godot license: https://docs.godotengine.org/en/stable/about/faq.html
- Godot command line: https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html
- Godot Movie Maker: https://docs.godotengine.org/en/stable/tutorials/animation/creating_movies.html
- Claude Code common workflows: https://code.claude.com/docs/en/common-workflows
- Copilot AGENTS.md announcement: https://github.blog/changelog/2025-08-28-copilot-coding-agent-now-supports-agents-md-custom-instructions/
