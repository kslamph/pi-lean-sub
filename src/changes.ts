import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runGit } from "./worktree.ts";

/**
 * Finds what changed in a git checkout since start(), whether committed or not, separate from what was already dirty.
 * Snapshots go to a temporary index and object store, so the repository itself is not touched.
 */
export class ChangeTracker {
	private readonly root: string;
	private readonly dir: string;
	private readonly env: Record<string, string>;
	private base = "";

	private constructor(root: string, dir: string, env: Record<string, string>) {
		this.root = root;
		this.dir = dir;
		this.env = env;
	}

	/** undefined when cwd is not in a git checkout or git cannot snapshot it. */
	static start(cwd: string): ChangeTracker | undefined {
		const paths = runGit(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-path", "index", "--git-path", "objects"]);
		const [root, index, objects] = paths.stdout.split("\n");
		if (!paths.ok || !root || !index || !objects) return undefined;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lean-sub-changes-"));
		fs.mkdirSync(path.join(dir, "objects"));
		const tracker = new ChangeTracker(root, dir, {
			GIT_INDEX_FILE: path.join(dir, "index"),
			GIT_OBJECT_DIRECTORY: path.join(dir, "objects"),
			GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
		});
		try {
			if (fs.existsSync(index)) fs.copyFileSync(index, path.join(dir, "index")); // keeps the stat cache, so only changed files are hashed
			tracker.base = tracker.snapshot() ?? "";
		} catch {
			// handled as "no snapshot"
		}
		if (tracker.base) return tracker;
		tracker.dispose();
		return undefined;
	}

	private snapshot(): string | undefined {
		const added = runGit(this.root, ["add", "-A"], this.env);
		const tree = added.ok ? runGit(this.root, ["write-tree"], this.env) : added;
		return tree.ok ? tree.stdout : undefined;
	}

	/** Writes the diff since start() to `diffFile` and returns the changed files ("" = none), or undefined if git failed. */
	write(diffFile: string): string | undefined {
		const now = this.snapshot();
		if (!now) return undefined;
		// Subagent logs and worktrees are not the child's work. Excluded here, because `git add` fails on an excluded path that is also ignored.
		const range = [this.base, now, "--", ".", ":(exclude).pi/subagents"];
		const names = runGit(this.root, ["diff", "--name-status", ...range], this.env);
		const diff = runGit(this.root, ["diff", "--no-ext-diff", `--output=${diffFile}`, ...range], this.env);
		return names.ok && diff.ok ? names.stdout : undefined;
	}

	dispose(): void {
		fs.rmSync(this.dir, { recursive: true, force: true });
	}
}
