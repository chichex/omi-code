// Los avisos del detalle no prometen un Enter directo: con confirmLabel hay que elegir la acción con Tab.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubDetail, workspaceDetail } from "../src/tui/workspace/details.ts";
import type { InfoDetail } from "../src/tui/workspace/details.ts";
import { ISSUE_TYPES } from "../src/tui/workspace/issue-worktree.ts";

const flat = (detail: InfoDetail): string => detail.content.map((entry) => typeof entry === "string" ? entry : "text" in entry ? entry.text : "").join("\n");
const item = { number: 1, title: "T", author: "a", labels: [], url: "u", draft: false, head: "h", base: "b", review: "" };

test("detalle de issue: el aviso pide elegir con Tab antes de Enter", () => {
	const fresh = flat(githubDetail({ kind: "issues", item, saved: undefined, body: "", staleBody: false, canBegin: true } as never));
	assert.match(fresh, /Tab/); assert.doesNotMatch(fresh, /(^|[.:] )Enter pide/);
	for (const phase of ["ready", "pending"]) {
		const text = flat(githubDetail({ kind: "issues", item, saved: { record: { phase, state: { triage: { type: "fix" }, branch: "b", worktree: "w" } } }, body: "", staleBody: false, canBegin: true } as never));
		assert.match(text, /Tab/); assert.doesNotMatch(text, /(^|[.:] )Enter pide/);
	}
});

test("detalle del worktree enlazado: el aviso pide elegir con Tab antes de Enter", () => {
	const git = { linked: true, branch: "x", detached: false, root: "/r", mainRoot: "/m", changeCount: 0, tracking: false } as never;
	const text = flat(workspaceDetail({ cwd: "/r", git, gitError: false }));
	assert.match(text, /Tab/); assert.doesNotMatch(text, /(^|[.:\n] ?)Enter vuelve/);
});

// #122: la fila de Issues y PRs ya no muestra autor, tipo ni worktree porque están en el detalle (Enter). Este test lo fija.
test("detalle de issue y PR: autor, clasificación local, rama y worktree están en el detalle que abre Enter", () => {
	const entries = (detail: InfoDetail) => new Map(detail.content.flatMap((entry) => typeof entry !== "string" && "label" in entry ? [[entry.label, entry.value] as const] : []));
	const record = { phase: "ready", state: { triage: { type: "fix" }, branch: "fix/issue-1-t", worktree: "/repo/.worktrees/issue-1" } };
	const issue = entries(githubDetail({ kind: "issues", item: { ...item, author: "ada" }, saved: { record }, body: "", staleBody: false, canBegin: true } as never));
	assert.equal(issue.get("Autor"), "ada"); assert.equal(issue.get("Clasificación local"), ISSUE_TYPES.fix.label);
	assert.equal(issue.get("Rama"), "fix/issue-1-t"); assert.equal(issue.get("Worktree"), "/repo/.worktrees/issue-1");
	const pr = entries(githubDetail({ kind: "prs", item: { ...item, author: "grace" }, saved: undefined, body: "", staleBody: false, canBegin: true } as never));
	assert.equal(pr.get("Autor"), "grace", "el autor de un PR también está en su detalle");
	assert.equal(entries(githubDetail({ kind: "issues", item, saved: undefined, body: "", staleBody: false, canBegin: true } as never)).has("Worktree"), false, "sin registro local no se inventa un worktree");
});
