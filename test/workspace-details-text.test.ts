// Los avisos del detalle no prometen un Enter directo: con confirmLabel hay que elegir la acción con Tab.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubDetail, workspaceDetail } from "../src/tui/workspace/details.ts";
import type { InfoDetail } from "../src/tui/workspace/details.ts";

const flat = (detail: InfoDetail): string => detail.content.map((entry) => typeof entry === "string" ? entry : "text" in entry ? entry.text : "").join("\n");
const item = { number: 1, title: "T", author: "a", labels: [], url: "u", draft: false, head: "h", base: "b", review: "" };

test("detalle de issue: el aviso pide elegir con Tab antes de Enter", () => {
	const fresh = flat(githubDetail({ kind: "issues", item, saved: undefined, body: "", staleBody: false, canBegin: true } as never));
	assert.match(fresh, /Tab/); assert.doesNotMatch(fresh, /Enter pide tu confirmación/);
	for (const phase of ["ready", "pending"]) {
		const text = flat(githubDetail({ kind: "issues", item, saved: { record: { phase, state: { triage: { type: "bug" }, branch: "b", worktree: "w" } } }, body: "", staleBody: false, canBegin: true } as never));
		assert.match(text, /Tab/); assert.doesNotMatch(text, /Enter pide tu confirmación/);
	}
});

test("detalle del worktree enlazado: el aviso pide elegir con Tab antes de Enter", () => {
	const git = { linked: true, branch: "x", detached: false, root: "/r", mainRoot: "/m", changeCount: 0, tracking: false } as never;
	const text = flat(workspaceDetail({ cwd: "/r", git, gitError: false }));
	assert.match(text, /Tab/); assert.doesNotMatch(text, /Enter vuelve al repo/);
});
