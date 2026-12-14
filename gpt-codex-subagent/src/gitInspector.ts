import { spawnSync } from "node:child_process";
import path from "node:path";
import type { GitFileStat, ScopeCheckResult } from "./types.js";

const posix = (value: string) => value.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");

export function matchesFilePattern(filePath: string, pattern: string): boolean {
  const file = posix(filePath);
  const rule = posix(pattern).replace(/\/+$/, "");
  if (!rule) return false;
  if (!rule.includes("*")) return file === rule || file.startsWith(rule + "/");
  const source = rule.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\/|\*\*|\*/g, token => token === "**/" ? "(?:.*/)?" : token === "**" ? ".*" : "[^/]*");
  return new RegExp(`^${source}$`).test(file);
}

function workspaceStats(workdir: string): Partial<ScopeCheckResult> {
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, {
      cwd: workdir, encoding: "utf8", windowsHide: true, timeout: 3000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    });
    return result.status === 0 ? result.stdout : "";
  };
  if (git("rev-parse", "--is-inside-work-tree").trim() !== "true") return { isGitRepo: false };
  const gitBranch = git("branch", "--show-current").trim() || undefined;
  const root = git("rev-parse", "--show-toplevel").trim() || workdir;
  const files = new Map<string, GitFileStat>();
  const entries = git("status", "--porcelain", "-z").split("\0");
  for (let index = 0; entries[index] && files.size < 100; index++) {
    const entry = entries[index];
    const status = entry.slice(0, 2).trim();
    const file = entry.slice(3);
    files.set(file, { path: posix(path.relative(workdir, path.resolve(root, file))), status });
    if (/[RC]/.test(status)) index++;
  }
  const stats = git("diff", "--numstat", "-z", "--no-relative").split("\0");
  for (let index = 0; stats[index]; index++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(stats[index]);
    if (!match) continue;
    const file = match[3] || stats[index += 2];
    const stat = files.get(file);
    if (stat && match[1] !== "-") {
      stat.added = Number(match[1]);
      stat.deleted = Number(match[2]);
    }
  }
  return { isGitRepo: true, gitBranch, workspaceChanges: [...files.values()] };
}

export function inspectWorkspaceAndScope(opts: {
  workdir: string;
  ownedFiles?: string[];
  forbiddenFiles?: string[];
  observedFiles?: string[];
  handoffChangedFiles?: string[];
}): ScopeCheckResult {
  const { workdir, ownedFiles = [], forbiddenFiles = [] } = opts;
  const normalize = (files: string[]) => new Set(files.filter(Boolean).map(file =>
    posix(path.relative(workdir, path.resolve(workdir, posix(file))))));
  const observed = normalize(opts.observedFiles ?? []);
  const observedFiles = [...observed];
  const matches = (file: string, patterns: string[]) => patterns.some(pattern => matchesFilePattern(file, pattern));
  const outOfScopeFiles = ownedFiles.length ? observedFiles.filter(file => !matches(file, ownedFiles)) : [];
  const forbiddenTouched = observedFiles.filter(file => matches(file, forbiddenFiles));
  const discrepancies: string[] = [];
  if (opts.handoffChangedFiles) {
    const reported = normalize(opts.handoffChangedFiles);
    for (const file of reported) if (!observed.has(file)) discrepancies.push(`GPT 声称修改但 Runner 未观察到：${file}`);
    for (const file of observed) if (!reported.has(file)) discrepancies.push(`Runner 观察到但 GPT 未报告：${file}`);
  }
  for (const file of outOfScopeFiles) discrepancies.push(`越界修改：${file}`);
  for (const file of forbiddenTouched) discrepancies.push(`触及禁改文件：${file}`);
  return { ownedFiles, forbiddenFiles, observedFiles, outOfScopeFiles, forbiddenTouched, discrepancies, ...workspaceStats(workdir) };
}
