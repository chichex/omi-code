import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readGit, type GithubItem } from "../src/tui/workspace/data.ts";
import { preparePrincipalSession } from "../src/tui/workspace/main-workspace.ts";
import { createIssueSession, issueTriageState, type IssueTriage } from "../src/tui/workspace/issue-triage.ts";
import { readSessionSnapshot } from "../src/tui/workspace/session-files.ts";
import { tempDir } from "./helpers/io.ts";

const router = { provider: "omi-development", id: "work-profile" };
const issue: GithubItem = { number: 42, title: "Arreglar filtro", url: "https://github.com/test/repo/issues/42", labels: [], author: "ada", updatedAt: "", draft: false, head: "", base: "", review: "" };
const triage: IssueTriage = { type: "fix", summary: "Corregir", rationale: "Roto", scope: [], acceptanceCriteria: [], questions: [] };
const baseEntry = { model: { provider: "anthropic", id: "claude-test" }, thinking: "low" };

async function fixture(home: string, saved?: unknown) {
	const root = join(home, "repo"); const sessionDir = join(home, "sessions"); await mkdir(root, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-b", "main"); git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
	await writeFile(join(root, "file.txt"), "main\n"); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-m", "main");
	const worktree = join(home, "repo-worktrees/issue-42"); await mkdir(join(home, "repo-worktrees"));
	git("worktree", "add", "-b", "fix/issue-42", worktree, "main");
	const snapshot = (await readGit(worktree))!;
	// Sin conversación previa del principal: /omi-main crea una sesión nueva desde la actual.
	const current = SessionManager.create(worktree, sessionDir, { parentSession: SessionManager.create(root, sessionDir).getSessionFile()! });
	current.appendMessage({ role: "user", content: "x", timestamp: Date.now() });
	if (saved) current.appendCustomEntry("omi-development-profile-base", saved);
	// Con el enrutador activo el modelo de la sesión es el virtual: nunca debe copiarse a otra sesión.
	const ctx = { cwd: worktree, sessionManager: current, model: router, thinkingLevel: "high" } as unknown as ExtensionContext;
	return { root, snapshot, ctx, sessionDir, git };
}
const models = (file: string) => readSessionSnapshot(file).then(s => s.getEntries().filter(e => e.type === "model_change").map(e => e.type === "model_change" ? `${e.provider}/${e.modelId}` : ""));

test("/omi-main con el enrutador activo copia el modelo base guardado, nunca el virtual", async t => {
	const f = await fixture(await tempDir(t), baseEntry);
	const options = { sessionDir: f.sessionDir, signal: new AbortController().signal, isCurrent: () => true };
	const result = await preparePrincipalSession(f.snapshot, f.ctx, options);
	assert.equal(result.created, true);
	assert.deepEqual(await models(result.sessionFile), ["anthropic/claude-test"]);
});

test("/omi-main con el enrutador y sin base guardado no escribe ningún cambio de modelo", async t => {
	const f = await fixture(await tempDir(t));
	const options = { sessionDir: f.sessionDir, signal: new AbortController().signal, isCurrent: () => true };
	const result = await preparePrincipalSession(f.snapshot, f.ctx, options);
	assert.equal(result.created, true);
	assert.deepEqual(await models(result.sessionFile), []);
});

for (const [name, saved, expected] of [["con base guardado", baseEntry, ["anthropic/claude-test"]], ["con base null", { model: null, thinking: "low" }, []], ["sin base", undefined, []]] as const) {
	test(`la sesión de issue con el enrutador activo ${name} no copia el modelo virtual`, async t => {
		const f = await fixture(await tempDir(t), saved);
		const tree = { branch: "fix/issue-42", worktree: f.root, baseCommit: "abc", baseBranch: "main" } as never;
		const file = await createIssueSession(issueTriageState(issue, triage, tree), issue, "body", f.ctx, f.sessionDir);
		assert.deepEqual(await models(file), expected);
	});
}
