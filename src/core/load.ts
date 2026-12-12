// A source's assets, unpacked and ready to draw, at its current state or at any commit. Shared by the command line,
// the MCP server, the web server and the terminal viewer.
import zlib from "node:zlib";
import { validateManifest, type Manifest } from "../manifest.ts";
import type { Built, Sources } from "../sources.ts";
import { loadAssets, type Assets } from "../view/model.ts";

export interface Loaded {
  built: Built;
  manifest: Manifest;
  assets: Assets;
}

const cache = new Map<Buffer, Loaded>();

/**
 * `at` is a branch, tag or commit; without it, the source as it is now, uncommitted changes included. A commit not
 * built yet is built only with `build: true` (people's own tools, devs on the hub); viewers read what's built.
 */
export async function load(sources: Sources, id: string, at?: string, opts: { force?: boolean; build?: boolean } = {}): Promise<Loaded> {
  const built = at ? await sources.manifestAt(id, at, { build: opts.build }) : await sources.manifest(id, { force: opts.force });
  const hit = cache.get(built.gz);
  if (hit) return hit;
  const manifest = validateManifest(JSON.parse(zlib.gunzipSync(built.gz).toString("utf8")));
  const loaded = { built, manifest, assets: loadAssets(manifest) };
  cache.set(built.gz, loaded);
  while (cache.size > 6) cache.delete(cache.keys().next().value as Buffer);
  return loaded;
}
