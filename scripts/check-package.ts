// Proves that env files and profile state cannot get into Git, the npm package or the Docker context.
// Works on a temporary copy with planted files. `--docker` also asks a real Docker daemon.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const copy = mkdtempSync(path.join(tmpdir(), "social-media-mcp-package-"));
const planted = [".env", ".env.alice", "data/alice/threads/state.db", "data/alice/facebook/state.db", "src/.env.alice", "src/data/alice/state.db"];

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
}

/** The subset of .dockerignore syntax that this repo uses: the last matching line decides. */
function inDockerContext(file: string, lines: string[]): boolean {
  let included = true;
  for (const line of lines) {
    const pattern = line.replace(/^!/, "").replaceAll(".", "\\.").replaceAll("**/", "\0").replaceAll("*", "[^/]*").replaceAll("\0", "(.*/)?");
    if (new RegExp(`^${pattern}(/|$)`).test(file)) included = line.startsWith("!");
  }
  return included;
}

try {
  for (const name of ["package.json", "package-lock.json", "README.md", "LICENSE", ".env.example", ".gitignore", ".dockerignore", "src"]) {
    cpSync(path.join(root, name), path.join(copy, name), { recursive: true });
  }
  for (const name of [...planted, "dist/main.js"]) {
    mkdirSync(path.dirname(path.join(copy, name)), { recursive: true });
    writeFileSync(path.join(copy, name), "planted");
  }

  execFileSync("git", ["init", "-q"], { cwd: copy });
  const tracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: copy, encoding: "utf8" }).trim().split("\n");
  assert.ok(tracked.includes(".env.example") && tracked.includes("src/main.ts"));
  assert.deepEqual(tracked.filter((name) => planted.includes(name)), [], "Git would accept private files");

  const npm = process.env["npm_execpath"];
  assert.ok(npm, "Run this with: npm run check:package");
  const packed = JSON.parse(execFileSync(process.execPath, [npm, "pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: copy, encoding: "utf8" }));
  // npm has returned both a list and an object keyed by package name.
  const [report] = (Array.isArray(packed) ? packed : Object.values(packed)) as [{ files: { path: string }[] }];
  assert.deepEqual(report.files.map((file) => file.path).sort(), ["LICENSE", "README.md", "dist/main.js", "package.json"]);

  const lines = readFileSync(path.join(copy, ".dockerignore"), "utf8").split(/\r?\n/).filter((line) => line && !line.startsWith("#"));
  const source = files(path.join(root, "src")).filter((name) => name.endsWith(".ts")).map((name) => `src/${name}`);
  const expected = ["LICENSE", "package-lock.json", "package.json", ...source].sort();
  const all = files(copy).filter((name) => !name.startsWith(".git/"));
  assert.deepEqual(all.filter((name) => inDockerContext(name, lines)).sort(), expected);

  if (process.argv.includes("--docker")) {
    const out = path.join(copy, "context-out");
    execFileSync("docker", ["build", "-q", "-f", "-", "--output", `type=local,dest=${out}`, copy], { input: "FROM scratch\nCOPY . /\n" });
    assert.deepEqual(files(out).sort(), expected);
  }
  console.log(`OK: planted env files and state stay out of Git, npm and ${process.argv.includes("--docker") ? "a real Docker context" : "the .dockerignore rules"}`);
} finally {
  rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
}
