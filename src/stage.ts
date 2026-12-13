// A new game's first files: what setup writes into a game it starts (a local game, or a new repo it creates on GitHub),
// with the brief the person's coding agent stands the game up from. The game isn't stood up while its AGENTS.md
// carries STAND_UP_MARK: the agent pane starts the agent with STAND_UP_PROMPT until then, and the brief has the agent
// take the mark out once the game runs.
import fs from "node:fs";
import path from "node:path";

export const STAND_UP_MARK = "<!-- glassgames:stand-up -->";

/** What the agent is started with in a game that isn't stood up yet. */
export const STAND_UP_PROMPT = "Stand up this game with me: AGENTS.md in this folder says how. Start by asking me what I want to make.";

/** What a game folder shouldn't share: secrets, and engines' and editors' build output and caches. */
const GITIGNORE = ["# Secrets", ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "", "# Build output and caches", "bin/", "obj/", "build/", "Build/", "Builds/", "Library/", "Temp/", "Logs/", ".godot/", "node_modules/", "dist/", "", "# This computer's own", ".DS_Store", "Thumbs.db", "*.swp", ".vs/", ".idea/", ""].join("\n");

const brief = (name: string): string => `# ${name}

${STAND_UP_MARK}
## Stand up the game

GlassGames started this repo for a new game, and nothing is in it yet. Stand the game up with the person:

1. Bring in what the team has first: \`ggd sync\`. If someone has already started the game, build on what is there.
2. Ask what they want to make: the idea in a sentence or two, and the engine (Godot, Unity, a web game, a terminal
   game, or whatever they like). If they have no preference, suggest one that fits the idea and runs on this
   computer, and say why.
3. Make the project for that engine with one small playable thing in it, like something on screen that moves when
   they press a key. Run it, and show them how to run it.
4. Save it for the team: \`ggd save "Stand up the game"\`, then \`ggd sync\`.
5. Replace this section, the marker line above it included, with the game's own notes for agents: how to build, run
   and test it, and the conventions you chose. The next agent starts from those notes.

## Working here

- The GlassGames studio runs beside you, with the game's tasks, ideas, bugs and art. Its tools are on the
  \`glassgames\` MCP server.
- Save with \`ggd save "what changed"\`, and share with \`ggd sync\`.
`;

/** The files a new game starts with, by path in its folder. */
export function starterFiles(name: string): Record<string, string> {
  return {
    "README.md": `# ${name}\n\nA game made with GlassGames. It starts empty: open the studio (\`ggd open\`), and your coding agent stands the game up with you from AGENTS.md.\n`,
    ".gitignore": GITIGNORE,
    "AGENTS.md": brief(name),
    // Claude Code reads CLAUDE.md, and takes in AGENTS.md through the import; other agents read AGENTS.md itself.
    "CLAUDE.md": "@AGENTS.md\n",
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
