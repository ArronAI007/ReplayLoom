import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import os from "node:os";

export function makeGitRepo(files: Record<string, string> = { "app.txt": "old\n" }): {
  repo: string;
  base: string;
} {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-repo-"));
  fs.mkdirSync(repo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(repo, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, "utf8");
  }
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
  const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { repo, base };
}

export function git(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

export function readFile(p: string): string {
  return fs.readFileSync(p, "utf8");
}

export function nodeScript(script: string): string[] {
  return ["node", "-e", script];
}
