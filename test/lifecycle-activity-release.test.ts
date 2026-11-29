// Hueco c: una actividad que abrió un proceso muerto se cierra al reconciliar su operación, sin cobrar tiempo que nadie midió.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLifecycleConfig, lifecycleHash } from "../src/harness/lifecycle-config.ts";
import * as life from "../src/harness/lifecycle-state.ts";
import { releaseAbandonedActivities } from "../src/harness/lifecycle-activity-release.ts";
const repo = "acme/app", at = "2026-01-01T00:00:00Z", base = "a".repeat(40), head = "b".repeat(40);
function withDeadActivity(confirm: boolean) {
 const block = defaultLifecycleConfig(repo, "main"), pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "pin", author: "Ada", date: at, acceptedAt: at } };
 let s = life.bindLifecycleSubject(life.initializeLifecycle({ workflowId: "root", issue: 42, repo }, pin), { id: "subject", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: "c".repeat(64), mergedSha: null }, { id: "adoption", source: "person", at });
 s = life.beginLifecycleActivity(s, "operation:review-op", "sesion-muerta"); s = life.checkpointLifecycleActivity(s, "operation:review-op", "sesion-muerta", 5000, "active");
 s = life.reserveLifecycleOperation(s, { id: "review-op", key: "review", kind: "review", subjectId: "subject", targetId: null, correlationId: "corr-review-1", retryOf: null }, { id: "decision", kind: "review", subjectId: "subject", targetId: null, configHash: pin.accepted.blockHash, source: "person", at }, "sesion-muerta", at);
 if (confirm) s = life.confirmLifecycleOperation(s, { operationId: "review-op", correlationId: "corr-review-1", subjectId: "subject", targetId: null, verifiedSubjectId: "subject", externalId: "x", outcome: "failed", at });
 return s;
}
test("la actividad de otra sesión con su operación ya cerrada se cierra sin cobrar más tiempo", () => {
 const s = withDeadActivity(true), charged = s.budget.activeMilliseconds; assert.equal(s.segments[0]?.mode, "active");
 const out = releaseAbandonedActivities(s, "sesion-viva"); assert.equal(out.segments[0]?.mode, "closed"); assert.equal(out.segments[0]?.elapsedMilliseconds, 5000); assert.equal(out.budget.activeMilliseconds, charged);
 assert.equal(life.beginLifecycleActivity(out, "operation:otra", "sesion-viva").segments.length, 2, "ya se puede abrir otra actividad");
});
test("no cierra la de una operación sin cerrar, la de la propia sesión ni las que no son de una operación", () => {
 const open = withDeadActivity(false); assert.equal(releaseAbandonedActivities(open, "sesion-viva").segments[0]?.mode, "active");
 const done = withDeadActivity(true); assert.equal(releaseAbandonedActivities(done, "sesion-muerta").segments[0]?.mode, "active", "la propia la cierra su operación");
 const other = life.beginLifecycleActivity(releaseAbandonedActivities(done, "sesion-viva"), "ship:manual", "sesion-muerta"); assert.equal(releaseAbandonedActivities(other, "sesion-viva").segments.find(x => x.id === "ship:manual")?.mode, "active");
});
