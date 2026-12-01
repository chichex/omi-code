// #115: el presupuesto sale de Intentos y frena reintentos, no el cierre. Ready, Land y Ship no gastan el tope: sin esto,
// «Al rendirse = seguir» con el presupuesto agotado nunca llegaría a Land. Cada uno sigue pidiendo su propio permiso.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLifecycleConfig, lifecycleHash } from "../src/harness/lifecycle-config.ts";
import { bindLifecycleSubject, initializeLifecycle, lifecycleBudgetBlock } from "../src/harness/lifecycle-state.ts";

const repo = "acme/app", at = "2026-12-01T00:00:00Z";
test("con el tope agotado, reintentar se rechaza y cerrar (ready, Land) se admite", () => {
	const block = defaultLifecycleConfig(repo, "main");
	const pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "p", author: "Ada", date: at, acceptedAt: at } };
	const s = bindLifecycleSubject(initializeLifecycle({ workflowId: "w", issue: 1, repo }, pin), { id: "head1", repo, number: 2, branch: "feat", base: "main", headSha: "b".repeat(40), baseSha: "a".repeat(40), contentHash: "c".repeat(64), mergedSha: null }, { id: "adopt", source: "person", at });
	s.budget.attemptsUsed = block.budget.maxAttempts; s.budget.activeMilliseconds = block.budget.activeSeconds * 1000; s.stage = "ready";
	const intent = (kind: "review" | "ready" | "land") => ({ id: kind, key: kind, kind, subjectId: "head1", targetId: null, correlationId: kind, retryOf: null });
	assert.equal(lifecycleBudgetBlock({ ...s, stage: "review" }, intent("review"), "owner"), "Presupuesto global de intentos agotado");
	assert.equal(lifecycleBudgetBlock(s, intent("ready"), "owner"), "");
	assert.equal(lifecycleBudgetBlock(s, intent("land"), "owner"), "");
});
