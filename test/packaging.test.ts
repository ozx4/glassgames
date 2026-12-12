import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { archiveOf } from "../packaging/node_base.ts";
import { CLI_SOURCE, packaged, selfArgv, version } from "../src/self.ts";

test("from source, the hub's own commands are `node cli.ts SUBCOMMAND`, and another program can be named", () => {
  assert.equal(packaged, false);
  assert.deepEqual(selfArgv(["studio", "--pane", "tasks"]), [process.execPath, CLI_SOURCE, "studio", "--pane", "tasks"]);
  assert.deepEqual(selfArgv(["mcp"], { node: "node", cli: "/c.ts" }), ["node", "/c.ts", "mcp"]);
  assert.ok(fs.existsSync(CLI_SOURCE));
});

test("the version is package.json's from source", () => {
  assert.equal(version(), JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8")).version);
});

test("no source file starts its own script by path: every self-spawn goes through selfArgv", () => {
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (f.endsWith(".ts") && !f.endsWith("self.ts") && !f.endsWith("cli.ts")) {
        const lines = fs.readFileSync(f, "utf8").split("\n");
        lines.forEach((l, i) => {
          if (/process\.execPath,\s*\[?\s*(path\.|"|`)/.test(l)) bad.push(`${f}:${i + 1}`);
        });
      }
    }
  };
  walk(path.join(import.meta.dirname, "../src"));
  assert.deepEqual(bad, []);
});

test("each build target names a Node release archive and the binary inside it", () => {
  assert.deepEqual(archiveOf("darwin-arm64", "26.13.0"), { file: "node-v26.13.0-darwin-arm64.tar.gz", inside: "node-v26.13.0-darwin-arm64/bin/node", exe: "node" });
  assert.equal(archiveOf("linux-arm64", "26.13.0").file, "node-v26.13.0-linux-arm64.tar.xz");
  assert.deepEqual(archiveOf("win-x64", "26.13.0"), { file: "node-v26.13.0-win-x64.zip", inside: "node-v26.13.0-win-x64/node.exe", exe: "node.exe" });
});

// ---------- Windows: taking the Node.js project's signature off the base ----------

/** A minimal PE32+ file: MZ, PE header, an optional header with 16 data directories, and a body. */
function fakePe(o: { cert?: number; certAt?: number; trailing?: number } = {}): Buffer {
  const pe = 0x40;
  const opt = 240; // PE32+ optional header with 16 directories
  const head = Buffer.alloc(pe + 24 + opt + 64);
  head.write("MZ", 0, "latin1");
  head.writeUInt32LE(pe, 0x3c);
  head.write("PE\0\0", pe, "latin1");
  head.writeUInt16LE(opt, pe + 20);
  head.writeUInt16LE(0x20b, pe + 24);
  head.writeUInt32LE(16, pe + 24 + 108); // NumberOfRvaAndSizes
  const body = Buffer.concat([head, Buffer.alloc(100, 7)]);
  if (!o.cert) return body;
  const table = Buffer.alloc(o.cert, 9);
  const file = Buffer.concat([body, table, Buffer.alloc(o.trailing ?? 0)]);
  file.writeUInt32LE(o.certAt ?? body.length, pe + 24 + 112 + 4 * 8);
  file.writeUInt32LE(o.cert, pe + 24 + 112 + 4 * 8 + 4);
  return file;
}

test("a Windows base's signature is taken off whole: the table cut from the end and the directory zeroed", async () => {
  const { signatureOf, stripSignature } = await import("../packaging/pe.ts");
  const signed = fakePe({ cert: 64 });
  assert.deepEqual(signatureOf(signed), { offset: signed.length - 64, size: 64 });
  const clean = stripSignature(signed);
  assert.equal(clean.length, signed.length - 64);
  assert.equal(signatureOf(clean), undefined, "no signature left for jsign to trip over");
  assert.deepEqual(clean.subarray(0, 0x40), signed.subarray(0, 0x40), "the rest is untouched");
  // Already unsigned: unchanged. Padding to 8 bytes after the table is allowed.
  assert.equal(stripSignature(clean), clean);
  assert.equal(signatureOf(stripSignature(fakePe({ cert: 60, trailing: 4 }))), undefined);
  // A table that isn't at the end (what a build over a signed base leaves) is refused, not guessed at.
  assert.throws(() => stripSignature(fakePe({ cert: 64, certAt: 200 })), /isn't at the end/);
  assert.throws(() => stripSignature(Buffer.from("not a PE file at all, just text, long enough to have a header....")), /not a Windows executable/);
});

test("install.ps1 checks the release signature with Windows' own cryptography, not openssl or PowerShell 7", () => {
  const ps = fs.readFileSync(path.join(import.meta.dirname, "..", "packaging", "install.ps1"), "utf8");
  assert.match(ps, /CngKeyBlobFormat\]::EccPublicBlob/);
  assert.ok(!/& openssl/.test(ps), "a co-dev without Git or openssl must still be able to install");
});
