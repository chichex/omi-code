// Estado mínimo de Ship observe con merge externo; no ejecuta Git, comandos ni red.
import assert from "node:assert/strict";
import { defaultLifecycleConfig, defaultLifecycleTarget, lifecycleHash } from "../../src/harness/lifecycle-config.ts";
import { initializeLifecycle, bindLifecycleSubject } from "../../src/harness/lifecycle-state.ts";
import { acceptObservedMerge } from "../../src/harness/lifecycle-land.ts";
import { createWorkflow } from "../../src/harness/state.ts";
import { sourceHash } from "../../src/harness/model.ts";

export function questionShipping(provider: "omi" | "gha" = "omi") {
	const repo = "acme/app", at = "2026-01-01T00:00:00Z", head = "b".repeat(40), base = "a".repeat(40);
	const target = provider === "gha" ? defaultLifecycleTarget({ id: "release", timeoutSeconds: 60, provider: { kind: "gha", workflow: "release.yml", ref: "main", mode: "observe", contract: "github-release" }, evidence: { kind: "github-release", assets: ["app-linux-x64.tar.gz"], checksumsAsset: "checksums.txt" } }) : defaultLifecycleTarget({ id: "api", mode: "auto", timeoutSeconds: 60, provider: { kind: "omi", service: "api", environment: "stage", mode: "observe" }, evidence: { kind: "omi", health: { path: "/health", status: 200 }, version: { path: "/version", versionField: "version", commitField: "commit" } } });
	assert.ok("target" in target);
	const block = defaultLifecycleConfig(repo, "main"); block.ship = { status: "configured", targets: [target.target] };
	const pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "pin", author: "Ada", date: at, acceptedAt: at } };
	let lifecycle = initializeLifecycle({ workflowId: "root", issue: 42, repo }, pin);
	lifecycle = bindLifecycleSubject(lifecycle, { id: "subject", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: "e".repeat(64), mergedSha: null }, { id: "adopt", source: "person", at });
	const state = createWorkflow({ number: 42, title: "Change", body: "Scope", url: `https://github.com/${repo}/issues/42`, hash: sourceHash("Change", "Scope") }, { root: "/fixture", commonDir: "/fixture/.git", branch: "feat/work", baseCommit: base }, "root", at);
	state.lifecycle = lifecycle;
	state.publication = { status: "opened", head, url: `https://github.com/${repo}/pull/42`, number: 42 };
	state.pullRequest = { number: 42, url: state.publication.url, head, branch: "feat/work", base: "main", ownership: "adopted" };
	return acceptObservedMerge(state, { number: 42, state: "closed", draft: false, merged: true, merge_commit_sha: "c".repeat(40), head: { sha: head, ref: "feat/work", repo: { full_name: repo } }, base: { sha: base, ref: "main", repo: { full_name: repo } } }, { source: "external", at });
}
