import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { WorktreeInfo } from "./types.ts";

export function runGit(cwd: string, args: string[], env: Record<string, string> = {}): { ok: boolean; stdout: string; stderr: string } {
	const res = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: 30_000,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
	});
	return {
		ok: res.status === 0,
		stdout: (res.stdout ?? "").trim(),
		stderr: (res.stderr ?? "").trim(),
	};
}

export function createWorktree(cwd: string, runId: string): WorktreeInfo {
	const top = runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!top.ok || !top.stdout) {
		throw new Error(`worktree:true requires a git repository (cwd: ${cwd})`);
	}
	const repoRoot = top.stdout;
	const head = runGit(repoRoot, ["rev-parse", "--short", "HEAD"]);
	if (!head.ok || !head.stdout) {
		throw new Error(`worktree:true requires at least one commit in ${repoRoot}`);
	}

	const wtRoot = path.join(repoRoot, ".pi", "subagents", "worktrees");
	fs.mkdirSync(wtRoot, { recursive: true });

	const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
	const wtPath = path.join(wtRoot, safeId);
	const branch = `pi-lean-subagent/${safeId}`;

	const added = runGit(repoRoot, ["worktree", "add", "-b", branch, wtPath, "HEAD"]);
	if (!added.ok) {
		throw new Error(`Failed to create git worktree: ${added.stderr || added.stdout}`);
	}

	return {
		repoRoot,
		path: wtPath,
		branch,
		baseRef: head.stdout,
		cleaned: false,
	};
}

export function summarizeWorktree(info: WorktreeInfo): string {
	if (info.cleaned || !fs.existsSync(info.path)) {
		return `worktree ${info.branch} (cleaned)`;
	}
	const status = runGit(info.path, ["status", "--short"]);
	const commits = runGit(info.path, ["log", "--oneline", `${info.baseRef}..HEAD`]);
	const diffStat = runGit(info.path, ["diff", "--stat", info.baseRef]);

	const parts: string[] = [`branch: ${info.branch} (base ${info.baseRef})`, `path: ${info.path}`];
	if (commits.ok && commits.stdout) {
		parts.push(`commits:\n${commits.stdout}`);
	}
	if (diffStat.ok && diffStat.stdout) {
		parts.push(`diff:\n${diffStat.stdout}`);
	}
	if (status.ok && status.stdout) {
		parts.push(`uncommitted:\n${status.stdout}`);
	}
	if (!commits.stdout && !diffStat.stdout && !status.stdout) {
		parts.push("no changes");
	}
	return parts.join("\n");
}

export function cleanupWorktree(info: WorktreeInfo, deleteBranch = false): string {
	if (info.cleaned) return `Worktree ${info.branch} already cleaned.`;
	const rem = runGit(info.repoRoot, ["worktree", "remove", "--force", info.path]);
	if (!rem.ok && fs.existsSync(info.path)) {
		fs.rmSync(info.path, { recursive: true, force: true });
		runGit(info.repoRoot, ["worktree", "prune"]);
	}
	if (deleteBranch) {
		runGit(info.repoRoot, ["branch", "-D", info.branch]);
	}
	info.cleaned = true;
	return `Removed worktree ${info.path}${deleteBranch ? ` and deleted branch ${info.branch}` : ` (branch ${info.branch} kept)`}.`;
}
