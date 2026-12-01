// Detector y estado del lifecycle: qué se detecta en el checkout y cuándo se ofrece configurarlo. El wizard viejo se
// reemplazó por /omi-foundations (#115): sus bloques Review y Ship se prueban en development-process-*.test.ts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryKb } from "./helpers/mock-kb.ts";
import { acceptLifecycleConfig } from "./helpers/lifecycle.ts";
import { detectLifecycle } from "../src/harness/lifecycle-detect.ts";
import { lifecycleOnboardingStatus, shouldOfferLifecycleOnboarding } from "../src/harness/lifecycle-onboarding.ts";
import { reviewCandidates } from "../src/harness/lifecycle-recommendations.ts";
import { readLifecycle } from "../src/harness/lifecycle-kb.ts";
import { defaultLifecycleConfig, renderLifecycleBlock, type LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import { lifecycleTrustDir, readLifecycleTrust, type LifecycleKey } from "../src/harness/lifecycle-trust.ts";

const key: LifecycleKey = { kbUrl: "https://kb.example.test/mcp", product: "app", repo: "acme/app" };
const signal = () => AbortSignal.timeout(5000);
async function repo(t: TestContext) {
 const root = await realpath(await mkdtemp(join(tmpdir(), "omi-onboarding-"))); t.after(() => rm(root, { recursive: true, force: true }));
 await mkdir(join(root, ".github/workflows"), { recursive: true }); await mkdir(join(root, ".omi"));
 await writeFile(join(root, ".github/workflows/release.yml"), "on:\n  push:\n    tags: ['v*']\n  workflow_dispatch:\njobs:\n  release:\n    steps:\n      - run: gh release create\n");
 await writeFile(join(root, ".github/workflows/ci.yaml"), "on: [pull_request]\n");
 await writeFile(join(root, "outside.yml"), "on: workflow_dispatch\n"); await symlink(join(root, "outside.yml"), join(root, ".github/workflows/linked.yml"));
 await writeFile(join(root, ".github/workflows/huge.yml"), `on: workflow_dispatch\n${"#".repeat(300 * 1024)}\n`);
 await writeFile(join(root, "package.json"), JSON.stringify({ name: "app", scripts: { test: "node --test", deploy: "curl -H 'Authorization: Bearer SECRET' https://deploy" } }));
 await writeFile(join(root, "Dockerfile"), "FROM node:22\n");
 await writeFile(join(root, ".omi/project.json"), JSON.stringify({ version: 1, organizationSlug: "acme", projectSlug: "tienda", services: [{ name: "api", path: ".", port: 3000, dockerfile: "Dockerfile" }] }));
 return root;
}
async function snapshot(root: string): Promise<string[]> {
 const out: string[] = [];
 const walk = async (dir: string): Promise<void> => { for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) { const path = join(dir, entry.name); const info = await stat(path).catch(() => null); out.push(`${relative(root, path)}:${info?.mtimeMs}:${entry.isFile() ? (await readFile(path, "utf8")).length : "-"}`); if (entry.isDirectory()) await walk(path); } };
 await walk(root); return out;
}
// Workflow mínimo con los marcadores que valida el runtime de omi-review-v1.
const REVIEW_WORKFLOW = `name: Review
run-name: "\${{ inputs.correlation_id != '' && format('omi-review-v1 PR #{0} {1}', inputs.pr, inputs.correlation_id) || format('Review PR #{0}', inputs.pr) }}"
on:
  workflow_dispatch:
    inputs:
      pr:
        required: true
      expected_head_sha:
        required: false
      correlation_id:
        required: false
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/upload-artifact@v4
        with:
          name: omi-review-v1-\${{ inputs.correlation_id }}-\${{ github.run_id }}-\${{ github.run_attempt }}
          path: out/review.json
`;
const CORRELATION_INPUT = "      correlation_id:\n        required: false\n";
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-1", "claude-haiku-4-5"], EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** El mismo workflow con inputs de dispatch extra después de correlation_id, con la sangría de `inputs`. */
const withInputs = (inputs: string) => REVIEW_WORKFLOW.replace(CORRELATION_INPUT, `${CORRELATION_INPUT}${inputs}`);
// Como el claude-review.yml real: model y effort como choice con los valores del esquema.
const TUNABLE_REVIEW_WORKFLOW = withInputs(`      model:\n        type: choice\n        options:\n${MODELS.map(m => `          - ${m}\n`).join("")}      effort:\n        type: choice\n        options:\n${EFFORTS.map(e => `          - ${e}\n`).join("")}`);
async function fixture(t: TestContext, files: Record<string, string> = {}) {
 const root = await repo(t); for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text);
 const home = await realpath(await mkdtemp(join(tmpdir(), "omi-onboarding-home-"))); t.after(() => rm(home, { recursive: true, force: true }));
 const kb = memoryKb({ products: ["app"] }), trustDir = lifecycleTrustDir(home), detection = await detectLifecycle(root, signal());
 const status = async () => lifecycleOnboardingStatus(await readLifecycle(kb, key, root, signal()), await readLifecycleTrust(trustDir, key), detection);
 return { root, home, kb, trustDir, detection, status };
}

const reviewRepo = (t: TestContext, workflow = TUNABLE_REVIEW_WORKFLOW) => fixture(t, { ".github/workflows/claude-review.yml": workflow });
const legacyBlock = (change: (block: LifecycleConfig) => void = () => {}) => { const block = defaultLifecycleConfig(key.repo, "main"); block.ship = { status: "not-applicable", targets: [] }; change(block); return block; };

test("detector sólo lee workflows/scripts/manifiestos/vínculo, sin ejecutar ni seguir symlinks ni copiar valores", async t => {
 const root = await repo(t), before = await snapshot(root);
 const found = await detectLifecycle(root, signal());
 assert.deepEqual(found.workflows, [{ file: "ci.yaml", dispatch: false, release: false, contract: null }, { file: "release.yml", dispatch: true, release: true, contract: null }]);
 assert.deepEqual(found.scripts, ["deploy", "test"]); assert.deepEqual(found.manifests, ["Dockerfile", "package.json"]);
 assert.deepEqual(found.omi, { organization: "acme", project: "tienda", services: ["api"] });
 assert.deepEqual(found.skipped.sort(), [".github/workflows/huge.yml", ".github/workflows/linked.yml"]);
 assert.doesNotMatch(JSON.stringify(found), /SECRET|curl|node --test/, "valores de scripts no entran al contexto");
 assert.deepEqual(await snapshot(root), before, "detectar no escribe ni toca el repo");
 const empty = await realpath(await mkdtemp(join(tmpdir(), "omi-onboarding-empty-"))); t.after(() => rm(empty, { recursive: true, force: true }));
 assert.deepEqual(await detectLifecycle(empty, signal()), { workflows: [], scripts: [], manifests: [], omi: null, skipped: [] });
});

test("oferta contextual: al entrar al harness sin configuración; consultas simples/needs-info no preguntan", async t => {
 const f = await fixture(t), status = await f.status(); assert.equal(status.status, "unconfigured"); const local = await readLifecycleTrust(f.trustDir, key);
 assert.equal(shouldOfferLifecycleOnboarding("harness", status, local), true);
 assert.equal(shouldOfferLifecycleOnboarding("simple", status, local), false); assert.equal(shouldOfferLifecycleOnboarding("needs-info", status, local), false);
});

test("detector reconoce omi-review-v1 sólo con todos los marcadores del runtime, también en el claude-review.yml real", async t => {
 const f = await reviewRepo(t, REVIEW_WORKFLOW);
 assert.deepEqual(f.detection.workflows.find(w => w.file === "claude-review.yml"), { file: "claude-review.yml", dispatch: true, release: false, contract: "omi-review-v1", tuning: { model: [], effort: [] } }, "sin inputs model ni effort no hay qué fijar");
 const partial: [string, string][] = [
  ["sin-run-name.yml", REVIEW_WORKFLOW.replace(/^run-name:.*\n/m, "")],
  ["sin-head.yml", REVIEW_WORKFLOW.replace(/      expected_head_sha:\n        required: false\n/, "")],
  ["sin-correlacion.yml", REVIEW_WORKFLOW.replace(/      correlation_id:\n        required: false\n/, "")],
  ["sin-attempt.yml", REVIEW_WORKFLOW.replace("-${{ github.run_attempt }}", "")],
  ["sin-recibo.yml", REVIEW_WORKFLOW.replace("review.json", "salida.json")],
  ["sin-dispatch.yml", REVIEW_WORKFLOW.replace("workflow_dispatch", "pull_request")],
  // `gh workflow run` no puede disparar un workflow_dispatch comentado.
  ["dispatch-comentado.yml", REVIEW_WORKFLOW.replace("on:\n  workflow_dispatch:\n", "on:\n  pull_request:\n  # workflow_dispatch:\n")],
  // Una clave con el nombre del input en un step no es un input del dispatch.
  ["head-fuera-de-inputs.yml", REVIEW_WORKFLOW.replace(/      expected_head_sha:\n        required: false\n/, "").replace("          path: out/review.json\n", "          path: out/review.json\n          expected_head_sha: x\n")],
 ];
 for (const [file, text] of partial) assert.notEqual(text, REVIEW_WORKFLOW, file);
 const g = await fixture(t, Object.fromEntries(partial.map(([file, text]) => [`.github/workflows/${file}`, text])));
 for (const [file] of partial) assert.equal(g.detection.workflows.find(w => w.file === file)?.contract, null, file);
 const own = await detectLifecycle(fileURLToPath(new URL("..", import.meta.url)), signal());
 assert.equal(own.workflows.find(w => w.file === "claude-review.yml")?.contract, "omi-review-v1");
 assert.deepEqual(own.workflows.filter(w => w.contract !== null).map(w => w.file), ["claude-review.yml"], "release, CI y bump no son review");
});

// Un input que el workflow no declara hace fallar el dispatch (`Unexpected inputs`) y la Review termina en unknown.
test("detector: model y effort cuentan sólo si el workflow_dispatch los declara; un choice acota los valores", async t => {
 const tuning = async (file: string, text: string) => { const f = await reviewRepo(t, text); const found = f.detection.workflows.find(w => w.file === "claude-review.yml"); assert.ok(found?.contract === "omi-review-v1", file); return found.tuning; };
 assert.deepEqual(await tuning("real", await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8")), { model: MODELS, effort: EFFORTS }, "el claude-review.yml del repo");
 assert.deepEqual(await tuning("tunable", TUNABLE_REVIEW_WORKFLOW), { model: MODELS, effort: EFFORTS });
 assert.deepEqual(await tuning("string", withInputs("      model:\n        type: string\n      effort:\n        required: false\n")), { model: MODELS, effort: EFFORTS }, "un string (o sin type) acepta cualquier valor");
 assert.deepEqual(await tuning("sin sonnet", withInputs("      model:\n        type: choice\n        options:\n          - claude-opus-5-5\n          - claude-haiku-4-5\n          - gpt-5\n")), { model: ["claude-opus-5-5", "claude-haiku-4-5"], effort: [] }, "sólo los valores del choice que el esquema conoce");
 assert.deepEqual(await tuning("flujo", withInputs("      effort:\n        type: choice # profundidad\n        options: [low, \"high\"]\n")), { model: [], effort: ["low", "high"] }, "options en flujo, con comillas y comentarios");
 assert.deepEqual(await tuning("misma sangría", withInputs("      effort:\n        type: choice\n        options:\n        - low\n        - max\n")), { model: [], effort: ["low", "max"] }, "la lista puede ir a la altura de options");
 assert.deepEqual(await tuning("boolean", withInputs("      model:\n        type: boolean\n")), { model: [], effort: [] }, "otro tipo no acepta un modelo");
 assert.deepEqual(await tuning("choice sin options", withInputs("      model:\n        type: choice\n")), { model: [], effort: [] }, "un choice que no se puede leer no se ofrece");
 assert.deepEqual(await tuning("lista rota", withInputs("      effort:\n        type: choice\n        options:\n          - low\n          max\n")), { model: [], effort: [] }, "una línea que no es ítem invalida toda la lista");
 const elsewhere = REVIEW_WORKFLOW.replace("          path: out/review.json\n", "          path: out/review.json\n      - uses: anthropics/claude-code-action@v1\n        with:\n          model: claude-sonnet-5-5\n          effort: high\n");
 assert.deepEqual(await tuning("fuera de inputs", elsewhere), { model: [], effort: [] }, "un model: de un step no es un input de dispatch");
});

// GitHub rechaza un dispatch sin un input requerido que no tiene default, y «Default del workflow» no lo fija.
test("detector: un model o effort requerido sin default no se propone para Review; con default, sí", async t => {
 const required: [string, string, string[]][] = [
  ["model", withInputs("      model:\n        required: true\n        type: choice\n        options:\n          - claude-opus-5-5\n          - claude-sonnet-5-5\n"), ["model"]],
  ["effort", withInputs("      effort:\n        required: true # sin default\n"), ["effort"]],
  ["en flujo", withInputs("      model: { type: string, required: true }\n"), ["model"]],
 ];
 for (const [name, workflow, inputs] of required) {
  const f = await reviewRepo(t, workflow), found = f.detection.workflows.find(w => w.file === "claude-review.yml");
  assert.ok(found?.contract === "omi-review-v1", `${name}: cumple el contrato`); assert.deepEqual(found.tuning.required, inputs, name);
  assert.deepEqual((await f.status()).recommendations.map(r => r.kind), ["continuity"], `${name}: no recomienda un workflow que el default no puede disparar`);
  assert.deepEqual(reviewCandidates(f.detection), [], `${name}: /omi-foundations no lo ofrece para Review`);
 }
 const g = await reviewRepo(t, withInputs("      model:\n        required: true\n        default: claude-opus-5-5\n        type: choice\n        options: [claude-opus-5-5, claude-sonnet-5-5]\n"));
 const kept = g.detection.workflows.find(w => w.file === "claude-review.yml");
 assert.ok(kept?.contract === "omi-review-v1"); assert.deepEqual(kept.tuning, { model: ["claude-opus-5-5", "claude-sonnet-5-5"], effort: [] }, "con default, el workflow no exige fijarlo");
 assert.deepEqual((await g.status()).recommendations.map(r => r.kind), ["continuity", "review-gha"]);
});

test("recomendaciones: sin GHA detectado sólo continuidad; con continuidad y GHA ya elegido, ninguna; KB caída, ninguna", async t => {
 const f = await fixture(t); assert.deepEqual((await f.status()).recommendations.map(r => r.kind), ["continuity"], "sin configurar también avisa que para en draft");
 await acceptLifecycleConfig(f.kb, f.home, f.root, legacyBlock(b => { b.continuity = { entry: "ask", review: "ask", fix: "ask", land: "manual", ship: "manual" }; }));
 const configured = await f.status(); assert.deepEqual(configured.recommendations, []); assert.equal(shouldOfferLifecycleOnboarding("harness", configured, await readLifecycleTrust(f.trustDir, key)), false);
 const g = await reviewRepo(t); await acceptLifecycleConfig(g.kb, g.home, g.root, legacyBlock(b => { b.review.provider = { kind: "github", reviewers: ["ada"] }; b.continuity = { entry: "ask", review: "ask", fix: "ask", land: "manual", ship: "manual" }; }));
 assert.deepEqual((await g.status()).recommendations, [], "GitHub explícito no se reemplaza por recomendación");
 const down = await reviewRepo(t); down.kb.available = "KB caída"; assert.deepEqual((await down.status()).recommendations, []);
});

// Cambio de requisito del dueño (2026-11-23): una revisión pendiente de aceptar también se ofrece sola.
test("pendiente de aceptar se ofrece aunque no haya recomendaciones; en consultas simples no", async t => {
 const f = await fixture(t), withContinuity = legacyBlock(b => { b.continuity = { entry: "ask", review: "ask", fix: "ask", land: "manual", ship: "manual" }; });
 f.kb.perillas("app", `# Perillas de app\n\n${renderLifecycleBlock(withContinuity)}\n`);
 const pending = await f.status(), local = await readLifecycleTrust(f.trustDir, key);
 assert.equal(pending.status, "pending"); assert.deepEqual(pending.recommendations, []);
 assert.equal(shouldOfferLifecycleOnboarding("harness", pending, local), true);
 assert.equal(shouldOfferLifecycleOnboarding("simple", pending, local), false); assert.equal(shouldOfferLifecycleOnboarding("needs-info", pending, local), false);
});
