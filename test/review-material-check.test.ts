// Chequeo local del material antes de despachar la Review GHA: el motivo se dice antes de reservar nada.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { MAX_REVIEW_MATERIAL_BYTES, explainIncompleteMaterial } from "../src/harness/review-material.ts";
import { assertReviewMaterialReady } from "../src/tui/development-lifecycle-review-gha.ts";
import { localReviewFits, LOCAL_REVIEW_SYSTEM } from "../src/harness/lifecycle-local-review.ts";
import type { DevelopmentSession } from "../src/tui/development-session.ts";
import type { WorkflowV2 } from "../src/harness/model.ts";

const git = (root: string, ...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
async function repoWith(t: TestContext, files: Record<string, string>) {
 const root = await realpath(await mkdtemp(join(tmpdir(), "omi-material-"))); t.after(() => rm(root, { recursive: true, force: true }));
 git(root, "init", "-q", "-b", "main"); git(root, "config", "user.email", "t@example.test"); git(root, "config", "user.name", "T"); git(root, "config", "commit.gpgsign", "false");
 await writeFile(join(root, "base.txt"), "base\n"); git(root, "add", "."); git(root, "commit", "-q", "-m", "base"); const baseSha = git(root, "rev-parse", "HEAD");
 for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
 git(root, "add", "."); git(root, "commit", "-q", "-m", "change"); const headSha = git(root, "rev-parse", "HEAD");
 const state = { checkout: { root } } as unknown as WorkflowV2, session = { lifecycle: { signal: AbortSignal.timeout(10000) } } as unknown as DevelopmentSession;
 return { state, session, subject: { repo: "acme/app", number: 7, headSha, baseSha } };
}
test("un diff que supera el tope no se despacha y el mensaje dice bytes y tope", async t => {
 const { state, session, subject } = await repoWith(t, { "big.txt": "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 10) });
 await assert.rejects(assertReviewMaterialReady(session, state, subject), (error: Error) => /No se despachó/.test(error.message) && /supera el tope de material de review: \d+ bytes > 300000/.test(error.message) && /ningún intento/.test(error.message));
});
test("un diff con un archivo sensible o binario dice el motivo; uno chico pasa", async t => {
 const sensitive = await repoWith(t, { ".env": "TOKEN=1\n" });
 await assert.rejects(assertReviewMaterialReady(sensitive.session, sensitive.state, sensitive.subject), /binarios o sensibles/);
 const small = await repoWith(t, { "ok.txt": "hola\n" });
 await assertReviewMaterialReady(small.session, small.state, small.subject);
});
test("el checkout fuera del HEAD del PR no es evidencia: no bloquea", async t => {
 const { state, session, subject } = await repoWith(t, { "big.txt": "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 10) });
 await assertReviewMaterialReady(session, state, { ...subject, headSha: "9".repeat(40) });
});
test("explainIncompleteMaterial distingue archivos de más, tamaño y sensibles", () => {
 const base = { materialHash: "h", diffBaseSha: "a".repeat(40), complete: false };
 assert.match(explainIncompleteMaterial({ ...base, prompt: "x", fileCount: 1001 }), /1001 archivos.*1000/);
 assert.match(explainIncompleteMaterial({ ...base, prompt: "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 1), fileCount: 3 }), /> 300000/);
 assert.match(explainIncompleteMaterial({ ...base, prompt: "corto", fileCount: 2 }), /binarios o sensibles/);
});
// R8: el tope de bytes (300000) y la ventana del modelo local (tokens) se comprueban antes de reservar, no después de gastar un intento.
test("R8: un diff que entra en el tope pero no en la ventana del modelo local se rechaza antes de reservar y dice las cifras", async t => {
 const { state, session, subject } = await repoWith(t, { "mid.txt": "x".repeat(150_000) });
 await assert.rejects(assertReviewMaterialReady(session, state, subject, { contextWindow: 100_000 }), (error: Error) => /No se revisó/.test(error.message) && /ventana del modelo \(100000 tokens\)/.test(error.message) && /ningún intento/.test(error.message));
 await assertReviewMaterialReady(session, state, subject, { contextWindow: 200_000 });
 await assertReviewMaterialReady(session, state, subject);
});
test("R8: localReviewFits es la misma cuenta que la comprobación de la review local", () => {
 assert.equal(localReviewFits(100_000, 200_000), true); assert.equal(localReviewFits(195_000, 200_000), false);
 assert.equal(localReviewFits(0, 8192 + 256 + Buffer.byteLength(LOCAL_REVIEW_SYSTEM)), true); assert.equal(localReviewFits(1, 8192 + 256 + Buffer.byteLength(LOCAL_REVIEW_SYSTEM)), false);
});
