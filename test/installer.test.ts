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

test("on Linux a missing shared library (libatomic on a minimal image) is named, with the command that fixes it,", { skip: !hasOpenssl }, async () => {
  const root = tmp();
  const k = key(root);
  const rel = path.join(root, "rel");
  const bin = "#!/bin/sh\necho fake ggd\n";
  fs.mkdirSync(rel);
  const hash = execFileSync("openssl", ["dgst", "-sha256", "-r"], { input: bin, encoding: "utf8" }).split(" ")[0];
  fs.writeFileSync(path.join(rel, "SHA256SUMS"), `${hash}  ggd-linux-x64\n`);
  execFileSync("openssl", ["dgst", "-sha256", "-sign", k.pem, "-out", path.join(rel, "SHA256SUMS.sig"), path.join(rel, "SHA256SUMS")]);
  fs.writeFileSync(path.join(rel, "ggd-linux-x64"), bin);
  // This computer is a Mac or a Linux box; the script only reads uname and ldd, so stand-ins make it a minimal Linux.
  const fakes = path.join(root, "fakes");
  fs.mkdirSync(fakes);
  fs.writeFileSync(path.join(fakes, "uname"), '#!/bin/sh\n[ "$1" = -s ] && echo Linux || echo x86_64\n', { mode: 0o755 });
  fs.writeFileSync(path.join(fakes, "ldd"), "#!/bin/sh\necho '\tlibatomic.so.1 => not found'\n", { mode: 0o755 });
  const srv = await serve(rel);
  try {
    const prefix = path.join(root, "prefix");
    const o = await install(["--prefix", prefix, "--pubkey", k.pub], { GGD_INSTALL_BASE: srv.base, PATH: `${fakes}:${process.env.PATH ?? "/usr/bin:/bin"}` });
    // installed, but it can't run: a script must not carry on as if it worked
    assert.equal(o.code, 1, o.text);
    assert.match(o.text, /lacks the shared library libatomic\.so\.1/);
    assert.match(o.text, /apt-get install libatomic1/);
    assert.ok(fs.existsSync(path.join(prefix, "bin", "ggd")));
    // found in review: glibc's ldd also prints "version `GLIBC_x' not found" lines; that is a too-old C library, not libatomic
    fs.writeFileSync(path.join(fakes, "ldd"), "#!/bin/sh\necho \"./ggd: /lib/x86_64-linux-gnu/libc.so.6: version \\`GLIBC_2.34' not found (required by ./ggd)\"\n", { mode: 0o755 });
    const old = await install(["--prefix", path.join(root, "prefix2"), "--pubkey", k.pub], { GGD_INSTALL_BASE: srv.base, PATH: `${fakes}:${process.env.PATH ?? "/usr/bin:/bin"}` });
    assert.equal(old.code, 1, old.text);
    assert.match(old.text, /glibc\) is too old; ggd needs GLIBC_2\.34/);
    assert.ok(!/libatomic|lacks the shared library/.test(old.text), old.text);
  } finally {
    srv.close();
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

test("windows: removing GlassGames stops only this install's bridge, on removal only, never by image name", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8");
  for (const [, body] of wxs.matchAll(/<!--([\s\S]*?)-->/g)) assert.ok(!body.includes("--"), "an XML comment can't contain two dashes (wix build fails): " + body.slice(0, 60));
  const code = wxs.replace(/<!--[\s\S]*?-->/g, "");
  assert.ok(!/\/IM\b|taskkill|schtasks/i.test(code), "nothing in the installer kills by image name or touches the task itself");
  const cmd = /<SetProperty Id="WixQuietExecCmdLine" Value="([^"]*)"/.exec(code)?.[1] ?? "";
  assert.equal(cmd, "&quot;[INSTALLFOLDER]ggd.exe&quot; bridge uninstall --if-mine", "ggd's own, scoped uninstall of the ggd being removed");
  assert.match(code, /<SetProperty Id="WixQuietExecCmdLine"[^>]*Condition="REMOVE AND NOT UPGRADINGPRODUCTCODE"/);
  assert.match(code, /<CustomAction Id="StopBridge" DllEntry="WixQuietExec" BinaryRef="Wix4UtilCA_X64"/, "no console window");
  const exec = /<InstallExecuteSequence>([\s\S]*?)<\/InstallExecuteSequence>/.exec(code)?.[1] ?? "";
  assert.match(exec, /<Custom Action="StopBridge" Before="InstallValidate" Condition="REMOVE AND NOT UPGRADINGPRODUCTCODE" \/>/, "removal only, never an upgrade");
  assert.ok(!/StopBridge/.test(/<InstallUISequence>[\s\S]*?<\/InstallUISequence>/.exec(code)?.[0] ?? ""), "absent from the UI sequence");
  assert.match(code, /<CustomAction Id="StartApp"[^>]*Impersonate="yes"/, "Finish starts the app as the person");
});

test("both installers end with \"Open when installed\": the studio opens once setup is done", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8");
  assert.match(wxs, /WIXUI_EXITDIALOGOPTIONALCHECKBOXTEXT" Value="Open when installed/);
  assert.match(wxs, /WIXUI_EXITDIALOGOPTIONALCHECKBOX" Value="1"/, "ticked unless the person unticks it");
  assert.match(wxs, /<Publish Dialog="ExitDialog" Control="Finish" Event="DoAction" Value="StartApp" Condition="WIXUI_EXITDIALOGOPTIONALCHECKBOX = 1 and NOT Installed" \/>/);
  assert.match(wxs, /<SetProperty Id="WixShellExecTarget" Value="\[APPFOLDER\]GlassGames\.exe" Sequence="ui" After="CostFinalize" \/>/, "Finish opens the app");
  assert.match(wxs, /<CustomAction Id="StartApp" DllEntry="WixShellExec" BinaryRef="Wix4UtilCA_X64"/, "through ShellExecute: an exe custom action in Finish's DoAction fails with 1631 and starts nothing");
  assert.ok(!/<CustomAction Id="StartApp"[^>]*ExeCommand/.test(wxs), "no ExeCommand custom action for Finish (proved on a real PC: it opened no window)");
  assert.ok(!/powershell/i.test(/<CustomAction Id="StartApp"[^>]*>/.exec(wxs)![0]), "no PowerShell in Finish");
  const msiSh = fs.readFileSync(path.join(PACKAGING, "windows", "build-msi.sh"), "utf8");
  assert.match(msiSh, /-ext WixToolset\.UI\.wixext -ext WixToolset\.Util\.wixext/, "the MSI build loads the util extension WixShellExec comes from");
  assert.match(wxs, /<Shortcut Id="AppShortcut" Name="GlassGames" [^>]*Target="\[APPFOLDER\]GlassGames\.exe"[^>]*Icon="GlassGames\.ico"/, "the Start menu's GlassGames opens the app, with the GlassGames icon");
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

test("the Windows MSI ships the Studio Manager: its folder, the glassgames:// keys, the WebView2 check, and ggd where it always was", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8");
  // ggd.exe and MinGit stay in Programs\ggd (install.ps1 and the app expect it there); the app has its own folder.
  assert.match(wxs, /<Directory Id="INSTALLFOLDER" Name="ggd">/);
  assert.match(wxs, /<Directory Id="APPFOLDER" Name="GlassGames" \/>/);
  assert.match(wxs, /<File Id="GgdExe" Source="ggd\.exe" Name="ggd\.exe" \/>/);
  assert.match(wxs, /<Files Include="app\\\*\*" \/>/, "every file of the publish folder");
  assert.match(wxs, /ARPPRODUCTICON" Value="GlassGames\.ico"/);
  // The link: URL protocol, icon and command, each under HKCU, and the whole key removed on uninstall.
  const root = 'Root="HKCU" Key="Software\\Classes\\glassgames';
  assert.ok(wxs.includes(`${root}" Type="string" Value="URL:GlassGames"`));
  assert.ok(wxs.includes(`${root}" Name="URL Protocol"`));
  assert.ok(wxs.includes(`${root}\\DefaultIcon" Type="string" Value="&quot;[APPFOLDER]GlassGames.exe&quot;,0"`));
  assert.ok(wxs.includes(`${root}\\shell\\open\\command" Type="string" Value="&quot;[APPFOLDER]GlassGames.exe&quot; &quot;%1&quot;"`));
  assert.match(wxs, /<RemoveRegistryKey Action="removeOnUninstall" Root="HKCU" Key="Software\\Classes\\glassgames" \/>/);
  assert.match(wxs, /<RemoveFolder Id="RemoveAppFolder" Directory="APPFOLDER" On="uninstall" \/>/);
  // The app's data (%LOCALAPPDATA%\GlassGames) is the person's: the package neither installs nor removes it.
  assert.ok(!/LocalAppDataFolder"[\s\S]*Name="GlassGames"[\s\S]*RemoveFolderEx/.test(wxs) && !/RemoveFolderEx/.test(wxs));
  // WebView2's Evergreen runtime, in HKLM (both views) and HKCU; the MSI alone stops with a message that names Microsoft's link.
  const guid = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
  assert.ok(wxs.includes(`Root="HKLM" Key="SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${guid}" Name="pv"`));
  assert.ok(wxs.includes(`Root="HKLM" Key="SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${guid}" Name="pv"`));
  assert.ok(wxs.includes(`Root="HKCU" Key="SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${guid}" Name="pv"`));
  assert.match(wxs, /<Launch Condition="Installed OR [^"]*WV2_HKCU[^"]*"\s+Message="GlassGames needs the Microsoft Edge WebView2 Runtime[^"]*LinkId=2124703/);
  // An upgrade over an older MSI (one with no app too) keeps working: the same UpgradeCode, and the same component GUIDs.
  assert.match(wxs, /UpgradeCode="c4c49932-ac22-4911-95bd-44ec36eba06e"/);
  assert.match(wxs, /<MajorUpgrade AllowSameVersionUpgrades="yes"/);
  for (const g of ["0bd4ef6f-7241-4670-b156-dfc491d57ca4", "3e2a95fa-4718-4b90-a146-ffcdbf30e140"]) assert.ok(wxs.includes(g), `component ${g} keeps its GUID`);
});

test("the Windows MSI carries the GitHub CLI, pinned and checked against GitHub's own checksum, with its license, on the PATH", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8");
  const sh = fs.readFileSync(path.join(PACKAGING, "windows", "build-msi.sh"), "utf8");
  // It lands beside ggd (ggd's ghBin and the app's Tools.Gh look for ggd\\gh\\bin\\gh.exe) and goes on the PATH after git's.
  assert.match(wxs, /<Directory Id="GhDir" Name="gh" \/>/);
  assert.match(wxs, /<Files Include="gh\\\*\*" \/>/);
  assert.match(wxs, /<Environment Id="GhPath" Name="PATH" Value="\[INSTALLFOLDER\]gh\\bin" Part="last"/);
  assert.match(wxs, /<ComponentGroupRef Id="GitHubCli" \/>/);
  // The pin: a version, the zip's SHA-256 (64 hex), a check before use, and the MIT license shipped with it.
  assert.match(sh, /^gh_version=\d+\.\d+\.\d+$/m);
  assert.match(sh, /^gh_sha256=[0-9a-f]{64}$/m);
  assert.match(sh, /gh_zip=gh_\$\{gh_version\}_windows_amd64\.zip/);
  assert.match(sh, /doesn't match the SHA-256 GitHub published/);
  assert.match(sh, /bin\/gh\.exe/);
  assert.match(sh, /\$work\/gh\/LICENSE/);
});

test("the setup installs Microsoft's WebView2 bootstrapper first when the runtime is missing, and the build records its hash", () => {
  const wxs = fs.readFileSync(path.join(PACKAGING, "windows", "setup.wxs"), "utf8");
  const pkg = /<ExePackage Id="WebView2"[\s\S]*?\/>/.exec(wxs)?.[0] ?? "";
  assert.match(pkg, /SourceFile="MicrosoftEdgeWebview2Setup\.exe"/);
  assert.match(pkg, /InstallArguments="\/silent \/install"/);
  assert.match(pkg, /DetectCondition="[^"]*WV2_HKLM64[^"]*WV2_HKLM32[^"]*WV2_HKCU/, "present in either HKLM view or HKCU: skipped");
  assert.ok(wxs.indexOf("<ExePackage") < wxs.indexOf("<MsiPackage"), "the runtime goes in before the MSI");
  const sh = fs.readFileSync(path.join(PACKAGING, "windows", "build-setup.sh"), "utf8");
  assert.ok(sh.includes("https://go.microsoft.com/fwlink/p/?LinkId=2124703"), "Microsoft's official link");
  assert.match(sh, /--proto '=https'/);
  assert.match(sh, /MicrosoftEdgeWebview2Setup\.exe sha256 \$\(shasum -a 256/, "the hash is in the build log");
  assert.match(sh, /Get-AuthenticodeSignature[\s\S]*O=Microsoft Corporation/, "and Windows must trust it as Microsoft's");
});

// Found live (2026-12-15): the 0.3.0 MSI carried GlassGames.exe, GlassGames.dll and GlassGames.Core.dll unsigned, which
// Windows 11's Smart App Control blocks. The MSI build signs the app's own files between publish and WiX, and a signed
// build refuses to run WiX while any program file in the app, or ggd.exe, lacks a valid signature.
test("windows: the MSI build signs the app's own files before WiX, and a signed build carries nothing unsigned", () => {
  const sh = fs.readFileSync(path.join(PACKAGING, "windows", "build-msi.sh"), "utf8");
  assert.match(sh, /--apply\|--paid-ok\) sign\+=\("\$1"\)/, "build-msi.sh takes --apply --paid-ok, as build-setup.sh does");
  assert.match(sh, /on_host -Step publish [\s\S]*?unsigned\.txt[\s\S]*?sign_app &&[\s\S]*?on_host -Step wix /, "publish, then sign, then WiX");
  // The host names every program file with no signature at all.
  assert.match(sh, /Get-ChildItem app -Recurse -File -Include \*\.exe, \*\.dll/);
  assert.match(sh, /Where-Object Status -eq 'NotSigned'[\s\S]*?unsigned\.txt/);

  // A signed build is --apply (or GGD_SIGN_APPLY=1, as lib.sh reads it).
  const detect = /^signed=0\n.*then signed=1; fi$/m.exec(sh)?.[0] ?? "";
  assert.ok(detect, "the signed-build line");
  const isSigned = (args: string[], apply = "") => spawnSync("bash", ["-c", `set -u; sign=(${args.join(" ")}); ${detect}; echo $signed`], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GGD_SIGN_APPLY: apply }, encoding: "utf8" }).stdout.trim();
  assert.equal(isSigned([]), "0");
  assert.equal(isSigned(["--paid-ok"]), "0");
  assert.equal(isSigned(["--apply", "--paid-ok"]), "1");
  assert.equal(isSigned([], "1"), "1");

  // sign_app itself, run with scp and sign-windows.sh standing in: what is fetched, signed and put back, and when it stops.
  const fn = /^sign_app\(\) \{[\s\S]*?^\}/m.exec(sh)?.[0] ?? "";
  assert.ok(fn, "sign_app");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-signapp-"));
  fs.mkdirSync(path.join(dir, "packaging"));
  fs.writeFileSync(path.join(dir, "packaging", "sign-windows.sh"), '#!/bin/bash\necho "sign $*" >> "$LOG"\n', { mode: 0o755 });
  const run = (unsigned: string, signed: 0 | 1) => {
    fs.writeFileSync(path.join(dir, "unsigned.txt"), unsigned);
    fs.rmSync(path.join(dir, "log"), { force: true });
    const script = `set -euo pipefail\nwork=$1 root=$1 host=winhost remote=gg-msi-1 signed=$2\nsign=(--apply --paid-ok)\nexport LOG=$1/log\nscp() { echo "scp $*" >> "$LOG"; }\n${fn}\nsign_app`;
    const r = spawnSync("bash", ["-c", script, "_", dir, String(signed)], { encoding: "utf8" });
    const log = fs.existsSync(path.join(dir, "log")) ? fs.readFileSync(path.join(dir, "log"), "utf8").replaceAll(dir, "W") : "";
    return { status: r.status, out: r.stdout + r.stderr, log };
  };
  // Ours, as Windows writes the list (CRLF): fetched, signed through sign-windows.sh with the flags, then put back.
  const ours = run("GlassGames.Core.dll\r\nGlassGames.dll\r\nGlassGames.exe\r\n", 1);
  assert.equal(ours.status, 0, ours.out);
  assert.equal(ours.log, [
    "scp -q -o BatchMode=yes winhost:gg-msi-1/app/GlassGames.Core.dll W/sign/GlassGames.Core.dll",
    "scp -q -o BatchMode=yes winhost:gg-msi-1/app/GlassGames.dll W/sign/GlassGames.dll",
    "scp -q -o BatchMode=yes winhost:gg-msi-1/app/GlassGames.exe W/sign/GlassGames.exe",
    "sign --apply --paid-ok W/sign/GlassGames.Core.dll W/sign/GlassGames.dll W/sign/GlassGames.exe",
    "scp -q -o BatchMode=yes W/sign/GlassGames.Core.dll winhost:gg-msi-1/app/GlassGames.Core.dll",
    "scp -q -o BatchMode=yes W/sign/GlassGames.dll winhost:gg-msi-1/app/GlassGames.dll",
    "scp -q -o BatchMode=yes W/sign/GlassGames.exe winhost:gg-msi-1/app/GlassGames.exe",
    "",
  ].join("\n"));
  // Not ours (another vendor's file, a nested path, a name that only ends in GlassGames): a signed build stops before
  // copying or signing anything.
  for (const other of ["WebView2Loader.dll", "x\\GlassGames.dll", "NotGlassGames.dll", "GlassGames.exe.config", "-o.dll", "../GlassGames.dll"]) {
    const r = run(`GlassGames.exe\r\n${other}\r\n`, 1);
    assert.equal(r.status, 1, other);
    assert.match(r.out, /isn't ours to sign/, other);
    assert.equal(r.log, "", `${other}: nothing fetched or signed`);
  }
  // An unsigned (test) build says so and signs only ours (a dry run in sign-windows.sh); nothing listed, nothing done.
  const test = run("GlassGames.exe\nWebView2Loader.dll", 0);
  assert.equal(test.status, 0, test.out);
  assert.match(test.out, /note: the app's publish carries WebView2Loader\.dll unsigned/);
  assert.match(test.log, /^sign --apply --paid-ok W\/sign\/GlassGames\.exe$/m);
  assert.ok(!test.log.includes("WebView2Loader"));
  const none = run("", 1);
  assert.equal(none.status, 0, none.out);
  assert.equal(none.log, "");
  fs.rmSync(dir, { recursive: true, force: true });

  // A signed build's WiX step refuses anything Windows doesn't accept as signed, ggd.exe included, before WiX runs.
  assert.match(sh, /on_host -Step wix -Version "\$version" \$\(\[ "\$signed" = 0 \] \|\| echo -Signed\)/);
  const wix = sh.slice(sh.indexOf("if ($Signed) {"), sh.indexOf("& $wix build"));
  assert.match(wix, /Programs \| Where-Object Status -ne 'Valid'/);
  assert.match(wix, /Get-AuthenticodeSignature ggd\.exe/);
  assert.match(wix, /throw "a signed build carries program files/);
  assert.ok(sh.indexOf("if ($Signed) {") > sh.indexOf("if ($Step -eq 'publish') {") && sh.indexOf("if ($Signed) {") < sh.indexOf("& $wix build"), "checked before WiX runs");
  // The flags parse: with them and no key, the build stops at the key, not at its usage line.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-wintest-"));
  const exe = path.join(tmp, "ggd.exe");
  fs.writeFileSync(exe, "MZ");
  const r = spawnSync("bash", [path.join(PACKAGING, "windows", "build-msi.sh"), "--exe", exe, "--apply", "--paid-ok"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmp, GGD_WIN_BUILD_HOST: "no-such-host.invalid" }, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /a build needs the store's public key/);
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.match(fs.readFileSync(path.join(PACKAGING, "README.md"), "utf8"), /A Windows release is seven eSigner signatures:\nggd\.exe, the app's three files, the MSI, the setup's engine and the setup/);
});

test("the Windows build bakes the license key and refuses to run without it, in test builds and releases", () => {
  const sh = fs.readFileSync(path.join(PACKAGING, "windows", "build-msi.sh"), "utf8");
  assert.match(sh, /\[\[ "\$key" =~ \^\[A-Za-z0-9_-\]\{42\}\[AEIMQUYcgkosw048\]\$ \]\] \|\| \{ echo "error: a build needs the store's public key/);
  assert.match(sh, /-p:GGLicenseKey=\$Key/);
  assert.match(sh, /dotnet publish appsrc\\src\\GlassGames\.App\\GlassGames\.App\.csproj/);
  assert.match(sh, /-c', 'Release', '-p:Platform=x64'/);
  assert.match(sh, /COPYFILE_DISABLE=1 tar --no-xattrs --exclude='\._\*'/);
  assert.match(sh, /node -p "require\('\$root\/package\.json'\)\.version"/, "the version is package.json's");
  const all = fs.readFileSync(path.join(PACKAGING, "windows", "build-windows.sh"), "utf8");
  assert.match(all, /node packaging\/build\.ts --target win-x64[\s\S]*build-msi\.sh[\s\S]*build-setup\.sh/, "one command: ggd.exe, the app and MSI, then the setup");
  // The refusal runs: no key, nothing is built, nothing is uploaded (a stand-in ggd.exe and host that would fail if reached).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ggd-wintest-"));
  const exe = path.join(dir, "ggd.exe");
  fs.writeFileSync(exe, "MZ");
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, GGD_WIN_BUILD_HOST: "no-such-host.invalid" };
  for (const [script, args] of [["build-msi.sh", ["--exe", exe]], ["build-windows.sh", ["--exe", exe]]] as const) {
    const r = spawnSync("bash", [path.join(PACKAGING, "windows", script), ...args], { env, encoding: "utf8" });
    assert.equal(r.status, 2, script);
    assert.match(r.stderr, /a build needs the store's public key/, script);
  }
  const bad = spawnSync("bash", [path.join(PACKAGING, "windows", "build-msi.sh"), "--exe", exe], { env: { ...env, GG_LICENSE_KEY: "A".repeat(43), GG_STORE_URL: "https://evil.example/x" }, encoding: "utf8" });
  assert.match(bad.stderr, /GG_STORE_URL 'https:\/\/evil\.example\/x' is not an origin/, "a store address with a path is refused");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the Windows app has the GlassGames icon: an .ico of nine sizes, as the exe's icon and the window's", () => {
  const art = fs.readFileSync(path.join(PACKAGING, "windows", "render-art.swift"), "utf8");
  assert.match(art, /for px in \[16, 20, 24, 32, 40, 48, 64, 128, 256\]/);
  assert.match(art, /px >= 256 \? rep\.representation\(using: \.png/, "the 256 entry is a PNG");
  const app = path.join(PACKAGING, "windows", "app", "src", "GlassGames.App");
  assert.match(fs.readFileSync(path.join(app, "GlassGames.App.csproj"), "utf8"), /<ApplicationIcon>Assets\\GlassGames\.ico<\/ApplicationIcon>/);
  assert.match(fs.readFileSync(path.join(app, "MainWindow.cs"), "utf8"), /AppWindow\.SetIcon\(icon\)/);
  const ico = fs.readFileSync(path.join(app, "Assets", "GlassGames.ico"));
  assert.equal(ico.readUInt16LE(2), 1, "an icon file");
  const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + 16 * i] || 256);
  assert.deepEqual(sizes, [16, 20, 24, 32, 40, 48, 64, 128, 256]);
  const last = 6 + 16 * 8;
  assert.equal(ico.subarray(ico.readUInt32LE(last + 12), ico.readUInt32LE(last + 12) + 4).toString("latin1"), "\x89PNG");
  assert.match(fs.readFileSync(path.join(PACKAGING, "windows", "glassgames.wxs"), "utf8"), /<Icon Id="GlassGames\.ico" SourceFile="glassgames\.ico" \/>/);
});

test("neither app installs anything by itself: ggd deps install is called only from a button's handler (git and Tailscale) or from choosing a GitHub game (the pinned gh)", () => {
  const read = (f: string) => fs.readFileSync(path.join(PACKAGING, f), "utf8");
  // A call is allowed only inside these functions, each one run by a click.
  const calls = (src: string, re: RegExp, fn: RegExp): string[] => {
    const out: string[] = [];
    for (const m of src.matchAll(re)) {
      const before = src.slice(0, m.index);
      const owner = [...before.matchAll(/func (\w+)\(/g)].at(-1)?.[1] ?? "";
      out.push(owner);
    }
    return out.filter((o) => !fn.test(o));
  };
  const model = read("macos/Sources/Model.swift");
  assert.deepEqual(calls(model, /Deps\.install\(/g, /^(installTool|checkGitHub)$/), [], "Mac: no install outside a click's handler (setUp's wait loop installs nothing)");
  assert.match(model, /func installTool\(/);
  assert.doesNotMatch(read("macos/Sources/Steps.swift"), /xcode-select/, "Mac: the button goes through ggd, not straight to Apple's installer");
  assert.match(read("macos/Sources/Steps.swift"), /Button\(m\.installingTool == tool\.id \? "Installing…" : "Install"\)/);
  const win = read("windows/app/src/GlassGames.Core/ViewModels/SetupModel.cs");
  assert.equal([...win.matchAll(/InstallDepAsync\(/g)].length, 1, "Windows: one call");
  assert.match(win, /public async Task InstallToolAsync\(string id\)[\s\S]*InstallDepAsync\(id\)/);
  // Neither app passes --install-missing to setup: setup installs nothing on their behalf.
  for (const f of ["macos/Sources/Engine.swift", "macos/Sources/Model.swift", "windows/app/src/GlassGames.Core/Engine/Ggd.cs", "windows/app/src/GlassGames.Core/ViewModels/SetupModel.cs"]) assert.ok(!read(f).includes("install-missing"), f);
});

test("release.json is summed with the binaries, and what the updaters read from it validates", async () => {
  const { SUMMED, releaseJson } = await import("../packaging/build.ts");
  assert.ok(SUMMED.test("release.json"));
  assert.ok(!SUMMED.test("release.json.sig") && !SUMMED.test("my-release.json"));
  const { validRelease, compareVersions } = await import("../src/update.ts");
  const r = validRelease(JSON.parse(releaseJson("0.3.0", "  Faster.  \n")));
  assert.deepEqual(r, { version: "0.3.0", tag: "v0.3.0", notes: "Faster.", notesUrl: "https://github.com/ozx4/glassgames/releases/tag/v0.3.0" });
  assert.equal(compareVersions(r.version, "0.2.8"), 1);
});

// Windows has hosted since 0.3.0 (setup's canHost includes win32), but the README, the packaging notes and install.ps1
// went on saying Windows can only join (found 2026-12-15, after it had been noted once already).
test("the docs don't say Windows can't host while setup lets a Windows PC host", () => {
  const setup = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "setup.ts"), "utf8");
  assert.match(setup, /const canHost = [^;]*d\.platform === "win32"/, "setup lets Windows host");
  const root = path.join(import.meta.dirname, "..");
  const files = ["README.md", "packaging/README.md", "packaging/install.ps1", ...fs.readdirSync(path.join(root, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), "utf8").replace(/\s+/g, " ");
    assert.ok(!/Windows[^.]{0,40}(can'?t|cannot|can not) host|join,? but can'?t host|hosting needs a Mac or Linux/i.test(text), `${f} says Windows can't host`);
  }
});
