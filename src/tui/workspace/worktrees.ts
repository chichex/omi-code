// Los worktrees que Git tiene registrados para un repo: `/omi-main` verifica que el checkout actual sea uno de ellos antes
// de volver al principal. Sólo lectura: nunca checkout, stash, merge, rebase ni reset.
import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { childEnvironment } from "../../core/process-environment.ts";
import type { GitSnapshot } from "./data.ts";

export type WorktreeCommand = (args: string[], cwd: string, signal?: AbortSignal) => Promise<{ code: number; stdout: string; stderr: string }>;
const gitCommand: WorktreeCommand = (args, cwd, signal) => new Promise((resolve, reject) => {
	execFile("git", ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, ...args], {
		cwd, signal, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true,
		env: { ...childEnvironment(process.env), GIT_TERMINAL_PROMPT: "0" },
	}, (error, stdout, stderr) => {
		if (error && typeof error.code !== "number") { reject(error); return; }
		resolve({ code: error && typeof error.code === "number" ? error.code : 0, stdout: String(stdout), stderr: String(stderr) });
	});
});

export interface RegisteredWorktree { worktree: string; branch?: string }
export async function registeredWorktrees(git: Pick<GitSnapshot, "root">, signal?: AbortSignal, run: WorktreeCommand = gitCommand): Promise<RegisteredWorktree[]> {
	const result = await run(["worktree", "list", "--porcelain", "-z"], git.root, signal);
	if (result.code !== 0) throw new Error("No se pudo verificar git worktree list");
	const trees: RegisteredWorktree[] = [];
	for (const field of result.stdout.split("\0")) {
		if (field.startsWith("worktree ")) trees.push({ worktree: field.slice(9) });
		else if (field.startsWith("branch ") && trees.length) trees[trees.length - 1]!.branch = field.slice(7);
	}
	return trees;
}
