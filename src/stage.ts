// A new game's first files: what setup writes into a game it starts (a local game, or a new repo it creates on GitHub),
// with the brief the person's coding agent stands the game up from. The game isn't stood up while its AGENTS.md
// carries STAND_UP_MARK: the agent pane starts the agent with STAND_UP_PROMPT until then, and the brief has the agent
// take the mark out once the game runs.
import fs from "node:fs";
import path from "node:path";
import { readAsset, STARTER_GUIDES } from "./self.ts";

export const STAND_UP_MARK = "<!-- glassgames:stand-up -->";

/** What the agent is started with in a game that isn't stood up yet. */
export const STAND_UP_PROMPT = "Stand up this game with me: AGENTS.md in this folder says how. Start by asking me what I want to make.";

/** What a game folder shouldn't share: secrets, and engines' and editors' build output and caches. */
const GITIGNORE = ["# Secrets", ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "", "# Build output and caches", "bin/", "obj/", "build/", "Build/", "Builds/", "Library/", "Temp/", "Logs/", ".godot/", "node_modules/", "dist/", "", "# This computer's own", ".DS_Store", "Thumbs.db", "*.swp", ".vs/", ".idea/", ""].join("\n");

/** The language section of the brief: pros, cons and the FOSS to build a whole game with (guides/languages-and-engines.md
 *  has the detail). The stand-up agent replaces it with the stack it chose. */
export const LANGUAGE_TABLE = `| Language | Pros | Cons | FOSS to build a whole game |
| --- | --- | --- | --- |
| GDScript | Quickest to a playable 2D or 3D game; plain-text scenes and scripts an agent can edit | Only in Godot | Godot |
| C# | The most common indie language (mostly through Unity, which isn't FOSS); big ecosystem | Godot's C# can't export to the web | Godot (.NET), MonoGame, FNA, Stride |
| C++ | Full control and speed; the usual route to consoles | Slow builds, memory bugs, more to write yourself | SDL3, raylib, Godot (GDExtension), O3DE |
| Rust | Fast and memory-safe | Long compiles; younger engines with few shipped games | Bevy, Fyrox, Macroquad |
| JavaScript / TypeScript | Plays in any browser, shared with a link; agents know it well | Lower performance ceiling; app stores need a wrapper | Phaser, PixiJS, three.js, Babylon.js, Excalibur |
| Lua | Small and quick for 2D | Fewer libraries; the web and phones take extra work | LÖVE (Defold is free but not FOSS) |
| Python | The easiest to read; quick prototypes | Slow; hard to ship to the web or phones | pygame-ce, Arcade |
| Java / Kotlin | One codebase for desktop, Android, iOS and the web | Packaging the JVM | libGDX, jMonkeyEngine |
| Go | Simple, quick builds, easy cross-compiling | A small game ecosystem | Ebitengine |

With no preference: Godot with GDScript. It is FOSS (MIT), exports to PC, the web, Android and iOS, reaches consoles
through porting companies and the Godot Foundation's console route, and keeps its scenes in text an agent can read
and change. Where the game ships:
guides/platform-pc.md, guides/platform-web.md, guides/platform-mobile.md and guides/platform-console.md.`;

const brief = (name: string): string => `# ${name}

${STAND_UP_MARK}
## Stand up the game

GlassGames started this repo for a new game, and nothing is in it yet. Stand the game up with the person:

1. Bring in what the team has first: \`ggd sync\`. If someone has already started the game, build on what is there.
2. In your first message, ask two things: what they want to make, in a sentence or two, and where people should
   play it: on PC, in a browser, on phones, or on consoles later.
3. In that same message, show them the whole menu, not only what this computer has: every row of "Choosing a
   language and engine" below, one line each with the engine, what it suits and whether it is installed here, and
   Unity or Unreal (not FOSS) if they ask. Never leave an option out because it isn't installed: installing it is
   part of standing the game up. Once they answer, recommend the one that fits their idea and where it ships, and
   say why. guides/languages-and-engines.md has more on each, and guides/agent-routing.md says which routes suit you
   as a coding agent.
4. Make the project for the engine they choose, with one small playable thing in it, like something on screen that
   moves when they press a key. Run it, and show them how to run it.
5. Save it for the team: \`ggd save "Stand up the game"\`, then \`ggd sync\`.
6. Replace this section and "Choosing a language and engine", the marker line above included, with the game's own
   notes for agents: the language and engine you chose and why, how to build, run and test it, and the conventions
   you chose. The next agent starts from those notes. Keep guides/: it says how to publish when the game is ready.

## Choosing a language and engine (to be replaced)

The short version, until the game has its stack. Everything named here is free and open source unless it says
otherwise; guides/languages-and-engines.md has the licenses, versions and sources.

${LANGUAGE_TABLE}

## Working here

- The GlassGames studio runs beside you, with the game's tasks, ideas, bugs and art. Its tools are on the
  \`glassgames\` MCP server.
- Save with \`ggd save "what changed"\`, and share with \`ggd sync\`.
- guides/ is reference written for coding agents: languages and engines, publishing on PC, the web, phones and
  consoles, and routes for each coding agent. Start at guides/README.md.
`;

/** The files a new game starts with, by path in its folder. */
export function starterFiles(name: string): Record<string, string> {
  return {
    "README.md": `# ${name}\n\nA game made with GlassGames. It starts empty: open the studio (\`ggd open\`), and your coding agent stands the game up with you from AGENTS.md.\n`,
    ".gitignore": GITIGNORE,
    "AGENTS.md": brief(name),
    // Claude Code reads CLAUDE.md, and takes in AGENTS.md through the import; other agents read AGENTS.md itself.
    "CLAUDE.md": "@AGENTS.md\n",
    // Gemini CLI reads GEMINI.md unless told otherwise (guides/agent-routing.md); a GEMINI.md would be read twice by
    // Antigravity, which reads AGENTS.md and GEMINI.md both.
    ".gemini/settings.json": `${JSON.stringify({ context: { fileName: ["AGENTS.md", "GEMINI.md"] } }, null, 2)}\n`,
    // Reference for the game's agents, which the brief points to: languages and engines, each platform, agent routes.
    ...Object.fromEntries(STARTER_GUIDES.flatMap((g) => {
      const text = readAsset(`assets/starter/guides/${g}`)?.toString("utf8");
      return text ? [[`guides/${g}`, text]] : [];
    })),
  };
}

/** True while the game in `repo` isn't stood up: its AGENTS.md still carries the mark. */
export function needsStandUp(repo: string | undefined): boolean {
  if (!repo) return false;
  try {
    return fs.readFileSync(path.join(repo, "AGENTS.md"), "utf8").includes(STAND_UP_MARK);
  } catch {
    return false;
  }
}
