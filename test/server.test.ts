import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import type { AddressInfo } from "node:net";
import { parseConfig } from "../src/config.ts";
import type { Person } from "../src/identity.ts";
import { createHub } from "../src/server.ts";
import { RunError } from "../src/run.ts";
import { MANIFEST_FORMAT, Sources } from "../src/sources.ts";

// The identify stub answers by a value the test sets, never by anything in the request: that is the property
// under test (a forged Tailscale header must change nothing).
let who: Person | undefined;
let base = "";
let server: http.Server;
let builds = 0;
let failNext = false;
let stateKey = 1;
let clock = 0;
const logged: string[] = [];

before(async () => {
  const cfg = parseConfig({ localOwner: false, hostnames: ["hub.test", "127.0.0.1"], sources: [{ id: "demo", repo: ".", command: ["x"] }] }, process.cwd());
  const sources = new Sources(
    { ...cfg, dataDir: "/nonexistent-dir-for-tests" },
    {
      run: async (cmd) => {
        builds++;
        if (failNext) throw new RunError("the command failed", `${cmd.join(" ")}: exited with 1: /secret/path/stack trace`);
        return JSON.stringify({ format: MANIFEST_FORMAT, name: "t", palette: ["#000000"], groups: [], scenes: [] });
      },
      state: async () => ({ key: `k${stateKey}`, commit: "abc1234" }),
      now: () => clock,
    },
  );
  server = createHub({ cfg, identify: async () => who, sources, log: (l) => logged.push(l) });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

function req(path: string, opts: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const r = http.request(`${base}${path}`, { method: opts.method ?? "GET", headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    r.on("error", reject);
    r.end();
  });
}

test("health needs no person; everything else does", async () => {
  who = undefined;
  assert.equal((await req("/healthz")).status, 200);
  assert.equal((await req("/")).status, 403);
  assert.equal((await req("/api/me")).status, 403);
});

test("a forged Tailscale login header gets nobody in", async () => {
  who = undefined;
  const r = await req("/api/me", { headers: { "Tailscale-User-Login": "owner@example.com", "Tailscale-User-Name": "Owner", "X-Forwarded-For": "100.64.0.1" } });
  assert.equal(r.status, 403);
});

test("only the configured host names are answered", async () => {
  who = { login: "ada@example.com", name: "Ada", role: "dev", via: "tailscale" };
  assert.equal((await req("/api/me", { headers: { Host: "evil.example" } })).status, 421);
  assert.equal((await req("/api/me", { headers: { Host: "hub.test:8787" } })).status, 200);
});

test("the page and the API answer a known person, with security headers", async () => {
  who = { login: "ada@example.com", name: "Ada", role: "viewer", via: "tailscale" };
  const page = await req("/");
  assert.equal(page.status, 200);
  assert.match(String(page.headers["content-security-policy"]), /default-src 'self'/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  const me = JSON.parse((await req("/api/me")).body);
  assert.equal(me.role, "viewer");
});

test("static files can't escape the web folder", async () => {
  who = { login: "ada@example.com", name: "Ada", role: "owner", via: "tailscale" };
  assert.equal((await req("/web/../src/server.ts")).status, 404);
  assert.equal((await req("/web/%2e%2e/src/server.ts")).status, 404);
  assert.equal((await req("/web/%2e%2e%2fhub.json")).status, 404);
  assert.equal((await req("/web/app.js")).status, 200);
});

test("the manifest is served with its commit; rebuilding needs dev and the hub's own origin", async () => {
  who = { login: "v@example.com", name: "V", role: "viewer", via: "tailscale" };
  const m = await req("/api/sources/demo/manifest");
  assert.equal(m.status, 200);
  assert.equal(m.headers["x-source-commit"], "abc1234");
  assert.equal(JSON.parse(m.body).format, MANIFEST_FORMAT);
  const before = builds;
  await req("/api/sources/demo/manifest");
  assert.equal(builds, before, "the same state is not built twice");
  assert.equal((await req("/api/sources/demo/rebuild", { method: "POST", headers: { Origin: base } })).status, 403, "viewer");
  who = { login: "d@example.com", name: "D", role: "dev", via: "tailscale" };
  assert.equal((await req("/api/sources/demo/rebuild", { method: "POST" })).status, 403, "no Origin");
  assert.equal((await req("/api/sources/demo/rebuild", { method: "POST", headers: { Origin: "http://evil.example" } })).status, 403, "other origin");
  assert.equal((await req("/api/sources/demo/rebuild", { method: "POST", headers: { Origin: base } })).status, 200);
  assert.equal(builds, before + 1);
  assert.equal((await req("/api/sources/nope/manifest")).status, 404);
});

test("odd request targets and undecodable paths are refused plainly", async () => {
  who = { login: "ada@example.com", name: "Ada", role: "owner", via: "tailscale" };
  assert.equal((await req("//x/healthz")).status, 400);
  assert.equal((await req("/\\x/healthz")).status, 400);
  assert.equal((await req("/web/%00.js")).status, 404);
  assert.equal((await req("/web/%E0%A4%A.js")).status, 404);
});

test("a failed build tells a viewer only a reference, a dev the detail, and the log everything", async () => {
  failNext = true;
  stateKey = 2;
  clock += 10_000; // past the few seconds a repo's state is trusted
  who = { login: "v@example.com", name: "V", role: "viewer", via: "tailscale" };
  const v = await req("/api/sources/demo/manifest");
  assert.equal(v.status, 500);
  const vb = JSON.parse(v.body);
  assert.equal(vb.error, "the command failed");
  assert.ok(vb.ref);
  assert.equal(vb.detail, undefined);
  assert.doesNotMatch(v.body, /secret/);
  assert.ok(logged.some((l) => l.includes(vb.ref) && l.includes("/secret/path")));
  // The failure is remembered: asking again doesn't rebuild.
  const before = builds;
  await req("/api/sources/demo/manifest");
  assert.equal(builds, before);
  who = { login: "d@example.com", name: "D", role: "dev", via: "tailscale" };
  const d = JSON.parse((await req("/api/sources/demo/manifest")).body);
  assert.match(d.detail, /secret\/path/);
  failNext = false;
  stateKey = 1;
  clock += 10_000;
});

test("a client without gzip gets the manifest unpacked", async () => {
  who = { login: "v@example.com", name: "V", role: "viewer", via: "tailscale" };
  const r = await req("/api/sources/demo/manifest", { headers: { "Accept-Encoding": "identity" } });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).format, MANIFEST_FORMAT);
});
