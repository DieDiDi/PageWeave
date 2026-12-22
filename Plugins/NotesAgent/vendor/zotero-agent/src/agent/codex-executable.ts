import type { Spawner } from "../types.ts";


// Match openai/codex's launcher: resolve the optional platform package from codex.js, falling back to the main
// package's vendor directory if that platform package cannot be resolved. Do not run the launcher to find out.
const LOCATE_NPM_CODEX = String.raw`
const fs = require("fs"), path = require("path"), { createRequire } = require("module");
const cli = process.argv[1];
const platform = process.platform;
const cpu = { x64: "x86_64", arm64: "aarch64" }[process.arch];
const suffix = { darwin: "apple-darwin" }[platform];
if (!cpu || !suffix) process.exit(1);
const launcher = fs.realpathSync(cli);
let root = path.dirname(path.dirname(launcher));
if (path.relative(root, launcher) !== path.join("bin", "codex.js") ||
    JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name !== "@openai/codex") process.exit(1);
try {
  root = path.dirname(createRequire(launcher).resolve("@openai/codex-" + platform + "-" + process.arch + "/package.json"));
} catch {}
const exe = path.join(root, "vendor", cpu + "-" + suffix, "bin", "codex");
if (fs.statSync(exe, { throwIfNoEntry: false })?.isFile()) console.log(exe);
`;

async function resolveNpmCodex(spawner: Spawner, env: Record<string, string>, node: string, cli: string): Promise<string | null> {
  const args = ["-e", LOCATE_NPM_CODEX, cli];
  const result = await spawner.run(node, args, { env, timeoutMs: 10_000 });
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/** A macOS npm PATH entry symlinked to codex.js. Other POSIX installations are left alone. */
export function resolveMacOSCodex(spawner: Spawner, env: Record<string, string>, node: string, cli: string): Promise<string | null> {
  return resolveNpmCodex(spawner, env, node, cli);
}
