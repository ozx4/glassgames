import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const INSTALL = path.join(import.meta.dirname, "..", "packaging", "install.sh");
const hasOpenssl = spawnSync("openssl", ["version"]).status === 0 && process.platform !== "win32";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ggd-inst-"));
const target = `ggd-${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;

/** A release folder: a stand-in binary, its SHA256SUMS, and a signature made with a throwaway P-256 key. */
function release(dir: string, key: { pem: string }, o: { binary?: string; sums?: (s: string) => string } = {}): void {
  const bin = "#!/bin/sh\necho fake ggd\n";
  fs.mkdirSync(dir, { recursive: true });
  const hash = execFileSync("openssl", ["dgst", "-sha256", "-r"], { input: bin, encoding: "utf8" }).split(" ")[0];
  const sums = `${hash}  ${target}\n`;
  fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums);
  execFileSync("openssl", ["dgst", "-sha256", "-sign", key.pem, "-out", path.join(dir, "SHA256SUMS.sig"), path.join(dir, "SHA256SUMS")]);
  fs.writeFileSync(path.join(dir, target), o.binary ?? bin);
  if (o.sums) fs.writeFileSync(path.join(dir, "SHA256SUMS"), o.sums(sums));
}

function key(dir: string): { pem: string; pub: string } {
  const pem = path.join(dir, "k.pem");
  const pub = path.join(dir, "k.pub");
  execFileSync("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", pem], { stdio: "ignore" });
  execFileSync("openssl", ["ec", "-in", pem, "-pubout", "-out", pub], { stdio: "ignore" });
  return { pem, pub };
}

async function serve(root: string): Promise<{ base: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    const file = path.join(root, path.normalize(req.url ?? "/"));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return void res.writeHead(404).end();
    res.writeHead(200).end(fs.readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

// The installer runs as a child so this process's event loop stays free to serve it.
function install(args: string[], env: Record<string, string>): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    const child = spawn("sh", [INSTALL, "--no-setup", ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.homedir(), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", (d: Buffer) => (text += d));
    child.stderr.on("data", (d: Buffer) => (text += d));
    child.on("close", (code) => resolve({ code: code ?? 1, text }));
  });
}

test("the installers download from the GitHub release over https, and refuse a key override there", { skip: !hasOpenssl }, async () => {
  const base = "https://github.com/ozx4/glassgames/releases/latest/download";
  assert.ok(fs.readFileSync(path.join(import.meta.dirname, "..", "packaging", "install.sh"), "utf8").includes(`RELEASE_BASE="${base}"`));
  assert.ok(fs.readFileSync(path.join(import.meta.dirname, "..", "packaging", "install.ps1"), "utf8").includes(`$ReleaseBase = '${base}'`));
  const k = key(tmp());
  const o = await install(["--pubkey", k.pub], {});
  assert.equal(o.code, 1);
  assert.match(o.text, /a release install uses only the key built into this script/);
  const e = await install([], { GGD_INSTALL_PUBKEY: k.pub });
  assert.match(e.text, /release install uses only the key/);
});

test("test mode needs a local address and a key, and says it is test mode", { skip: !hasOpenssl }, async () => {
  const k = key(tmp());
  assert.match((await install(["--pubkey", k.pub], { GGD_INSTALL_BASE: "http://example.com/x" })).text, /must be a local address/);
  // "127.0.0.1:1@other" is another host; so is a name that only starts like localhost.
  for (const sneaky of ["http://127.0.0.1:1@evil.invalid/x", "http://localhost.evil.invalid/x", "http://127.0.0.1.evil.invalid/x"]) {
    assert.match((await install(["--pubkey", k.pub], { GGD_INSTALL_BASE: sneaky })).text, /must be a local address/, sneaky);
  }
  assert.match((await install([], { GGD_INSTALL_BASE: "http://127.0.0.1:1/x" })).text, /needs --pubkey FILE/);
});

test("a tampered binary, a tampered SHA256SUMS and a different signing key are each refused, and nothing is installed", { skip: !hasOpenssl }, async () => {
  const work = tmp();
  const k = key(work);
  const other = key(fs.mkdtempSync(path.join(work, "o-")));
  const www = path.join(work, "www");
  release(path.join(www, "binary"), k, { binary: "#!/bin/sh\necho evil\n" });
  release(path.join(www, "sums"), k, { sums: (s) => s.replace(/^./, (c) => (c === "a" ? "b" : "a")) });
  release(path.join(www, "key"), other);
  const s = await serve(www);
  try {
    for (const [dir, why] of [["binary", /doesn't match its checksum/], ["sums", /signature of SHA256SUMS doesn't verify/], ["key", /signature of SHA256SUMS doesn't verify/]] as const) {
      const prefix = path.join(work, `p-${dir}`);
      const r = await install(["--pubkey", k.pub, "--prefix", prefix], { GGD_INSTALL_BASE: `${s.base}/${dir}` });
      assert.equal(r.code, 1, dir);
      assert.match(r.text, /REFUSED/);
      assert.match(r.text, why);
      assert.equal(fs.existsSync(path.join(prefix, "bin", "ggd")), false, `${dir}: nothing installed`);
    }
  } finally {
    s.close();
  }
});

test("a good release installs with no sudo into the prefix (Linux; on a Mac the stand-in fails codesign, which is the refusal we want)", { skip: !hasOpenssl }, async () => {
  const work = tmp();
  const k = key(work);
  release(path.join(work, "www", "good"), k);
  const s = await serve(path.join(work, "www"));
  try {
    const prefix = path.join(work, "p");
    const r = await install(["--pubkey", k.pub, "--prefix", prefix], { GGD_INSTALL_BASE: `${s.base}/good` });
    assert.match(r.text, /ok {2}SHA256SUMS is signed by the release key/);
    assert.match(r.text, /matches its signed checksum/);
    if (process.platform === "darwin") {
      assert.equal(r.code, 1);
      assert.match(r.text, /codesign --verify fails/);
    } else {
      assert.equal(r.code, 0, r.text);
      assert.equal(fs.statSync(path.join(prefix, "bin", "ggd")).mode & 0o111, 0o111);
    }
  } finally {
    s.close();
  }
});

test("install.sh embeds the release public key (P-256) and install.ps1 the same one", () => {
  const sh = fs.readFileSync(INSTALL, "utf8");
  const ps = fs.readFileSync(path.join(path.dirname(INSTALL), "install.ps1"), "utf8");
  const pem = /-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/=\n]+)-----END PUBLIC KEY-----/.exec(sh)![1];
  assert.ok(ps.includes(pem), "the same key in both");
  if (hasOpenssl) {
    const text = execFileSync("openssl", ["pkey", "-pubin", "-noout", "-text"], { input: `-----BEGIN PUBLIC KEY-----\n${pem}-----END PUBLIC KEY-----\n`, encoding: "utf8" });
    assert.match(text, /256 bit/);
  }
});

test("on macOS the installer requires Drycraf's notarized Developer ID, not spctl (which rejects every command-line tool)", () => {
  const sh = fs.readFileSync(path.join(import.meta.dirname, "..", "packaging", "install.sh"), "utf8");
  assert.ok(!/spctl --assess --type execute/.test(sh), "spctl --assess --type execute rejects a notarized CLI as 'not an app'");
  assert.match(sh, /--test-requirement="=anchor apple generic and certificate leaf\[subject\.OU\] = \\"\$APPLE_TEAM\\" and notarized"/);
  assert.match(sh, /^APPLE_TEAM=VL2TD4J8XF$/m);
});

test("sign-linux.sh's default list is the binaries and SHA256SUMS, not an earlier run's .sigstore.json bundles", () => {
  // Found re-signing 0.1.0 (2026-12-11): dist/ggd-linux-* also matched ggd-linux-x64.sigstore.json, which got signed too.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-signlist-"));
  fs.mkdirSync(path.join(dir, "dist"));
  for (const f of ["ggd-linux-x64", "ggd-linux-arm64", "ggd-linux-x64.sigstore.json", "ggd-linux-arm64.sigstore.json", "SHA256SUMS"]) fs.writeFileSync(path.join(dir, "dist", f), "x");
  const sh = fs.readFileSync(path.join(import.meta.dirname, "..", "packaging", "sign-linux.sh"), "utf8");
  const block = /^# The binaries, not the \.sigstore\.json[^\n]*\n(if \[ "\$\{#FILES\[@\]\}" = 0 \]; then[\s\S]*?\nfi)$/m.exec(sh)?.[1];
  assert.ok(block, "the default list's block");
  const out = execFileSync("bash", ["-c", `cd "$1" && FILES=() && ${block} && printf '%s\\n' "\${FILES[@]}"`, "_", dir], { encoding: "utf8" });
  assert.deepEqual(out.trim().split("\n"), ["dist/ggd-linux-arm64", "dist/ggd-linux-x64", "dist/SHA256SUMS"]);
  fs.rmSync(dir, { recursive: true });
});

test("SHA256SUMS covers every download: the binaries, the Mac disk images, and the Windows installer and setup", async () => {
  const { SUMMED } = await import("../packaging/build.ts");
  for (const f of ["ggd-darwin-arm64", "ggd-darwin-x64.dmg", "ggd-linux-x64", "ggd-win-x64.exe", "ggd-win-x64.msi", "ggd-win-x64-setup.exe"]) assert.ok(SUMMED.test(f), f);
  for (const f of ["ggd.mjs", "SHA256SUMS", "ggd-linux-x64.sigstore.json", "ggd-win-x64.msi.part", "ggd-win-x64-setup.exe.part"]) assert.ok(!SUMMED.test(f), f);
});

// The downloads themselves show GlassGames, not the system's plain disk and installer icons.
const PACKAGING = path.join(import.meta.dirname, "..", "packaging");

test("the Windows download is a GlassGames Setup .exe with the GlassGames icon around the MSI, never named setup.exe", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "setup.wxs"), "utf8");
  assert.match(wxs, /IconSourceFile="glassgames\.ico"/, "an .msi always shows Windows' own icon: the .exe carries ours");
  assert.match(wxs, /SplashScreenSourceFile="splash\.bmp"/);
  assert.match(wxs, /<bal:WixInternalUIBootstrapperApplication \/>/, "the MSI's own (branded) wizard is what people see");
  assert.match(wxs, /<MsiPackage SourceFile="ggd-win-x64\.msi" \/>/);
  const bundle = /<Bundle [^>]*UpgradeCode="([0-9a-f-]{36})"/.exec(wxs)?.[1];
  const msi = /<Package [^>]*UpgradeCode="([0-9a-f-]{36})"/.exec(fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8"))?.[1];
  assert.ok(bundle && msi && bundle !== msi, "the setup and the MSI each keep their own UpgradeCode");
  const sh = fs.readFileSync(path.join(PACKAGING, "windows", "build-setup.sh"), "utf8");
  assert.ok(!/-o setup\.exe\b/.test(sh), "Windows loads compatibility shims into a file named setup.exe");
  assert.match(sh, /on_host -Step build [\s\S]*sign-windows\.sh"[^\n]*engine\.exe"[\s\S]*on_host -Step reattach/, "the engine is signed between detach and reattach");
  const art = fs.readFileSync(path.join(PACKAGING, "windows", "render-art.swift"), "utf8");
  assert.match(art, /"splash\.bmp"/);
});

test("both installers end with \"Open when installed\": the studio opens once setup is done", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8");
  assert.match(wxs, /WIXUI_EXITDIALOGOPTIONALCHECKBOXTEXT" Value="Open when installed/);
  assert.match(wxs, /WIXUI_EXITDIALOGOPTIONALCHECKBOX" Value="1"/, "ticked unless the person unticks it");
  assert.match(wxs, /<CustomAction Id="StartSetup"[^>]*Set-Location \$HOME; ggd open&quot;" \/>/, "Finish runs ggd open: setup the first time, then the studio");
  assert.match(wxs, /<Shortcut Id="SetupShortcut" Name="GlassGames" [\s\S]*?ggd\.exe' open&quot;"/, "the Start menu's GlassGames opens the studio");
  const model = fs.readFileSync(path.join(PACKAGING, "macos", "Sources", "Model.swift"), "utf8");
  assert.match(model, /if !wasComplete, report\?\.complete == true \{[\s\S]*?finished\(\)/);
  // Setup done: the app becomes the Manage studio window (owner, 2026-12-13: "the Manage Studio interface needs to be the
  // new default post-setup"), and the studio opens once if "Open when installed" is ticked.
  assert.match(model, /func finished\(\) \{[\s\S]*?home = true\s+if openWhenInstalled, !openedWhenInstalled \{[\s\S]*?openStudio\(\)/);
  assert.match(fs.readFileSync(path.join(PACKAGING, "macos", "Sources", "Steps.swift"), "utf8"), /Toggle\(isOn: \$m\.openWhenInstalled\)[\s\S]*?"Open when installed"/);
});

test("the Mac app asks only what a person chooses: ggd installs and setup runs by themselves on the Setting up screen", () => {
  // Owner, 2026-12-13, at a screen of setup steps: "this should all be done on install, and only things that need a
  // manual input should be on the setup".
  const model = fs.readFileSync(path.join(PACKAGING, "macos", "Sources", "Model.swift"), "utf8");
  assert.match(model, /var flow: \[Step\] \{ \[\.welcome, \.side, a\.side == \.join \? \.invite : \.game, \.run\] \}/, "no install screen, no step list to click through, and no Done screen: Manage is home after setup");
  assert.match(model, /case \.run:\s+await setUp\(\)/, "setup starts when its screen shows");
  assert.match(model, /func setUp\(\) async \{[\s\S]*?if needsInstall \{\s+await install\(\)[\s\S]*?await runAll\(\)/, "ggd is installed first, then everything runs");
  const steps = fs.readFileSync(path.join(PACKAGING, "macos", "Sources", "Steps.swift"), "utf8");
  assert.ok(!/InstallStep|Keep Mine/.test(steps));
  assert.match(steps, /if m\.approvalPending \{ ApproveCard\(\) \}[\s\S]*?if m\.waitingForTools \{ ToolsCard\(\) \}[\s\S]*?FailureCard/, "only what needs the person is on it");
});

test("the Mac disk image mounts with the app's icon, put in after the Finder lays out the window", () => {
  const sh = fs.readFileSync(path.join(PACKAGING, "macos", "build-dmg.sh"), "utf8");
  const copy = sh.indexOf('cp "$app/Contents/Resources/AppIcon.icns" "$mnt/.VolumeIcon.icns"');
  const flag = sh.search(/xattr -wx com\.apple\.FinderInfo .*"\$mnt"/);
  const layout = sh.indexOf("osascript");
  const detach = sh.lastIndexOf('hdiutil detach -quiet "$mnt"');
  assert.ok(copy > 0 && flag > 0, "a .VolumeIcon.icns and the root's has-custom-icon flag");
  assert.ok(layout > 0 && copy > layout && flag > copy && detach > flag, "the Finder's layout removes a .VolumeIcon.icns copied in before it");
  assert.ok(!sh.includes('"$stage/.VolumeIcon.icns"'), "hdiutil create leaves the source folder's .VolumeIcon.icns out of the image");
});

test("every GitHub address of GlassGames in the tree names the one repo the plugin marketplace names", async () => {
  // The repo moved owners once (2026-12-12): the installers, docs and Windows links must all move together.
  const { PLUGIN_MARKETPLACE } = await import("../src/setup.ts");
  const root = path.join(import.meta.dirname, "..");
  const files = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).stdout.split("\0").filter((f) => f && !/\.(png|jpg|ico|icns|bmp|woff2?|mp4)$/.test(f));
  const seen = new Set<string>();
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), "utf8");
    for (const m of text.matchAll(/github\.com\/([A-Za-z0-9-]+)\/glassgames\b/g)) seen.add(m[1].toLowerCase());
  }
  assert.deepEqual([...seen], [PLUGIN_MARKETPLACE.split("/")[0]]);
});

test("the Mac app never reads a row's binding inside a change to the list the row comes from", () => {
  // Found live on 2026-12-12: the X on a person's row ran m.a.people.removeAll { $0.id == p.id }, where p reads the
  // model through the row's binding while removeAll holds it, and Swift aborted the app ("Simultaneous accesses").
  const dir = path.join(import.meta.dirname, "../packaging/macos/Sources");
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".swift"))) {
    const text = fs.readFileSync(path.join(dir, f), "utf8");
    const rows = [...text.matchAll(/ForEach\(\$[\w.]+\)\s*\{\s*\$(\w+)\s+in/g)].map((m) => m[1]);
    for (const row of rows) {
      const bad = new RegExp(`\\.(removeAll|removeFirst|removeLast|sort)\\s*(\\(where:\\s*)?\\{[^{}]*\\b${row}\\b`);
      assert.doesNotMatch(text, bad, `${f}: a change to a list reads the row binding ${row}; read what it needs first`);
    }
  }
});
