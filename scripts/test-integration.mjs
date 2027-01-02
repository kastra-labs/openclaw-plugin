// No Edge login, model credentials, external channels, or production state.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const host = resolve(process.argv[2] ?? join(root, "node_modules/openclaw"));
const temporary = mkdtempSync(join(tmpdir(), "kastra-openclaw-integration-"));
function run(args, cwd, env = process.env) {
  const result = spawnSync(args[0], args.slice(1), { cwd, env, encoding: "utf8", timeout: 180000, maxBuffer: 10 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${args.join(" ")} failed: ${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
try {
  // Release jobs retain the very tarball installed below, never a second pack.
  const destination = resolve(process.argv[3] ?? temporary);
  const [packed] = JSON.parse(run(["npm", "pack", "--json", "--ignore-scripts", "--pack-destination", destination], root));
  const names = packed.files.map(file => file.path);
  assert.ok(names.includes("dist/index.js") && names.includes("openclaw.plugin.json"));
  assert.ok(!names.some(name => name.startsWith("node_modules/") || name.endsWith(".test.js")));
  const install = join(temporary, "installation");
  mkdirSync(install);
  run(["npm", "install", "--prefix", install, "--prefer-offline", "--ignore-scripts", "--omit=dev", "--no-audit", "--no-fund", join(destination, packed.filename)], temporary);
  const plugin = join(install, "node_modules/@kastra_labs/openclaw");
  assert.equal(JSON.parse(readFileSync(join(plugin, "package.json"))).version, packed.version);
  const env = {
    PATH: process.env.PATH, HOME: join(temporary, "home"), TMPDIR: tmpdir(),
    OPENCLAW_STATE_DIR: join(temporary, "state"), OPENCLAW_CONFIG_PATH: join(temporary, "openclaw.json"),
    OPENCLAW_SKIP_CHANNELS: "1", OPENCLAW_DISABLE_DISCOVERY: "1",
    KASTRA_CONFIG: join(temporary, "missing.toml"), KASTRA_EDGE_DAEMON_SOCKET: join(temporary, "missing.sock"),
  };
  mkdirSync(env.HOME);
  mkdirSync(env.OPENCLAW_STATE_DIR);
  const skill = join(plugin, "skills/kastra-setup");
  const manifest = JSON.parse(readFileSync(join(plugin, "openclaw.plugin.json")));
  assert.ok(manifest.skills.includes("./skills"));
  const profile = JSON.parse(readFileSync(join(skill, "server.json")));
  const instructions = readFileSync(join(skill, "SKILL.md"), "utf8");
  assert.deepEqual(profile.oauth, { identity: "per-requester", scope: "kastra.account.read" });
  assert.equal(profile.auth, "oauth");
  assert.equal(profile.url, "https://api.kastra.ai/mcp/account");
  assert.equal(profile.transport, "streamable-http");
  assert.equal(new Set(profile.toolFilter.include).size, 12);
  for (const tool of profile.toolFilter.include) assert.ok(instructions.includes(`\`${tool}\``), tool);
  const readme = readFileSync(join(plugin, "README.md"), "utf8");
  for (const guide of [readme, instructions]) {
    assert.match(guide, /kastra-edge login[\s\S]*openclaw mcp set kastra-account/, "device login before chat installation");
    assert.match(guide, /`list_gateway_servers`[\s\S]*`list_gateway_tools`/);
  }
  assert.match(readme, /“In staging,[^”]*write access for me[^”]*Hold[^”]*”/);
  const runs = [["test-journal.mjs"], ["test-runtime.mjs"], ["test-gateway.mjs"], ["test-gateway.mjs"]];
  // The oldest CI host predates semantic support. Every new candidate must exercise it.
  if (JSON.parse(readFileSync(join(host, "package.json"))).version !== "2026.6.6") {
    // Use the host registry: the requester OAuth callback looks up mcp.servers.
    run([process.execPath, join(host, "openclaw.mjs"), "mcp", "set", "kastra-account", JSON.stringify(profile)], root, env);
    const saved = JSON.parse(readFileSync(env.OPENCLAW_CONFIG_PATH));
    assert.deepEqual(saved.mcp.servers["kastra-account"], profile);
    for (const mode of ["semantic", "semantic-rewrite", "semantic-throw", "semantic-timeout"]) runs.push(["test-gateway.mjs", mode]);
  }
  for (const [index, [script, mode]] of runs.entries()) {
    const state = join(temporary, "run-" + index);
    mkdirSync(state);
    const runEnv = { ...env, OPENCLAW_STATE_DIR: join(state, "state"), OPENCLAW_CONFIG_PATH: join(state, "openclaw.json") };
    mkdirSync(runEnv.OPENCLAW_STATE_DIR);
    process.stdout.write(run([process.execPath, join(root, "scripts", script), host, plugin, state, ...(mode ? [mode] : [])], root, runEnv));
  }
  if (JSON.parse(readFileSync(join(host, "package.json"))).version === "2026.11.6") {
    process.stdout.write(run([process.execPath, join(root, "scripts/test-reply-events.mjs"), host, plugin], root, env));
  }
  console.log(`Packed plugin ${packed.version}: installation, host, and gateway checks passed`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
