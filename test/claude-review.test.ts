// Claude Review (.github/workflows/claude-review.yml): el workflow a pedido que revisa un PR con Claude. Los scripts
// arman el diff fijo, corren al reviewer (que lee el repo del PR, y nada más, con Read, Grep y Glob) y publican un artefacto
// que el modelo no puede falsear. OMI Flow lo dispara como un lente de `pr` (#174).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { Value } from "typebox/value";
import { MAX_REVIEW_TURNS, READ_TOOLS, reviewFailure, reviewSystemPrompt, runReadonlyGhaReview, type ReadonlyReviewOptions, type ReadonlyReviewQuery, type ReadonlyReviewResult } from "../scripts/review-runner.ts";
import { finishStage, hiddenGit, hideGit, inspectReviewSubject, prepareReviewMaterial, restoreGit, reviewDeadline, reviewStage, sanitizeCheckout, REVIEW_BUDGET_MS, type FinishStageDeps, type ReviewStageDeps } from "../scripts/review-workflow.ts";
import { buildReviewArtifact, GhaReviewArtifactSchema, ModelReviewSchema, parseReviewDispatchInputs, REVIEW_REASONS, reviewLine } from "../scripts/review/contract.ts";
import { MAX_REVIEW_MATERIAL_BYTES } from "../scripts/review/material.ts";
import { SEVERITY_CRITERIA } from "../src/flow/severity.ts";

const repo = "acme/app", head = "b".repeat(40), base = "a".repeat(40), workflowSha = "e".repeat(40), correlationId = "12345678-1234-4234-8234-123456789abc";
const metadata = () => ({ repo, pr: 42, headSha: head, baseSha: base, diffBaseSha: base, materialHash: "f".repeat(64), materialComplete: true, fileCount: 1, correlationId, workflowSha, runId: 1001, runAttempt: 1 });
const artifact = () => ({ version: 1, contract: "omi-review-v1", ...metadata(), state: "complete", verdict: "pass", findings: [] });
const finding = (id = "F1") => ({ id, severity: "high", message: "Falta manejar error", path: "src/app.ts", line: 10 });

test("inputs nuevos se exigen juntos sin quitar pr manual legacy ni tolerar inyección", () => {
	assert.deepEqual(parseReviewDispatchInputs({ pr: "42" }), { kind: "legacy", pr: 42 });
	assert.deepEqual(parseReviewDispatchInputs({ pr: "42", sha: head, correlation_id: correlationId }), { kind: "strong", pr: 42, headSha: head, correlationId });
	for (const input of [{ pr: "42", sha: head }, { pr: "42", correlation_id: correlationId }, { pr: "$(run)" }, { pr: "0" }, { pr: "42", sha: "main", correlation_id: correlationId }, { pr: "42", sha: head, correlation_id: "bad\nname" },
		// El input se llama `sha`: el nombre viejo ya no vale.
		{ pr: "42", expected_head_sha: head, correlation_id: correlationId }]) assert.throws(() => parseReviewDispatchInputs(input));
});

test("producer construye metadata host y no acepta identidad/completitud declaradas por modelo", () => {
	const receipt = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [] }), "success");
	assert.deepEqual(receipt, artifact());
	const attempted = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [], headSha: "f".repeat(40), runId: 9, state: "complete" }), "success");
	assert.equal(attempted.headSha, head); assert.notEqual(attempted.state, "complete");
	for (const output of ["{broken", "", JSON.stringify({ verdict: "pass" })]) assert.equal(buildReviewArtifact(metadata(), output, "success").verdict, "unknown");
	assert.equal(buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [] }), "failure").verdict, "unknown");
});

test("success con hallazgos nunca pass; duplicado idéntico se deduplica, conflictivo incompleto", () => {
	const receipt = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [finding(), finding()] }), "success");
	assert.equal(receipt.findings.length, 1); assert.equal(receipt.verdict, "findings");
	const conflict = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [finding(), { ...finding(), message: "Otro hallazgo con mismo ID" }] }), "success");
	assert.equal(conflict.verdict, "unknown");
});

test("workflow conserva legacy y agrega ruta fuerte con productor trusted y tools desactivadas", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	for (const required of ["correlation_id:", "run-name:", "omi-review-v1", "scripts/review-workflow.ts", "actions/upload-artifact@", "persist-credentials: false", "ref: ${{ inputs.sha }}"]) assert.ok(workflow.includes(required), required);
	assert.match(workflow, /\n {6}sha:\n {8}description:/, "el input se llama sha, como el contrato"); assert.ok(!workflow.includes("expected_head_sha"));
	assert.match(workflow, /pr:\s*\n\s*description:/); assert.match(workflow, /gh pr comment/);
	const runner = await readFile(new URL("../scripts/review-runner.ts", import.meta.url), "utf8");
	for (const guard of ["tools: [...READ_TOOLS]", "settingSources: []", "strictMcpConfig: true", "mcpServers: {}", "ModelReviewSchema", "structured_output", "canUseTool"]) assert.ok(runner.includes(guard), guard);
	// Sin Bash, sin red y sin escritura: el reviewer sólo lee.
	assert.deepEqual([...READ_TOOLS], ["Read", "Grep", "Glob"]);
});

test("runner SDK fuerte observa opciones con Read/Grep/Glob y sin settings/MCP, y nunca pone credenciales en prompt", async () => {
	let captured: Options | undefined; let prompt = "";
	const query = (input: { prompt: string; options: Options }) => { captured = input.options; prompt = input.prompt; return (async function* () { yield { type: "system", subtype: "init", tools: ["StructuredOutput"] }; yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] }, usage: { input_tokens: 5, output_tokens: 2 } }; })(); };
	const result = await runReadonlyGhaReview({ material: "Diff completo fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: { PATH: "/bin", HOME: "/isolated", CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", GH_TOKEN: "fixture-gh", ANTHROPIC_API_KEY: "fixture-other" }, query });
	assert.equal(result.conclusion, "success"); assert.ok(captured); assert.deepEqual(captured.tools, ["Read", "Grep", "Glob"]); assert.deepEqual(captured.allowedTools, ["Read", "Grep", "Glob"]); assert.equal(captured.cwd, "/trusted", "cwd es lo que el llamador dice que es el checkout del PR"); assert.deepEqual(captured.settingSources, []); assert.deepEqual(captured.mcpServers, {}); assert.equal(captured.strictMcpConfig, true);
	assert.deepEqual(captured.skills, []); assert.deepEqual(captured.plugins, []); assert.equal(captured.persistSession, false);
	assert.equal(captured.env?.CLAUDE_CODE_OAUTH_TOKEN, "fixture-oauth"); assert.equal(captured.env?.GH_TOKEN, undefined); assert.equal(captured.env?.ANTHROPIC_API_KEY, undefined);
	assert.ok(!prompt.includes("fixture-oauth") && !prompt.includes("fixture-gh") && !String(captured.systemPrompt).includes("fixture-oauth"));
	const permission = await captured.canUseTool?.("Bash", { command: "echo not-executed" }, { signal: AbortSignal.timeout(1000), toolUseID: "tool1", requestId: "request1" }); assert.equal(permission?.behavior, "deny");
});

test("el system prompt del runner lleva el criterio de severidad y el schema de salida no cambia", async () => {
	let captured: Options | undefined;
	const query = (input: { prompt: string; options: Options }) => { captured = input.options; return (async function* () { yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "findings", findings: [{ id: "F1", severity: "low", message: "Renombrar", path: null, line: null }] } }; })(); };
	const result = await runReadonlyGhaReview({ material: "Diff completo fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query });
	assert.equal(result.conclusion, "success"); assert.ok(String(captured?.systemPrompt).includes(SEVERITY_CRITERIA));
	assert.deepEqual(captured?.outputFormat, { type: "json_schema", schema: { ...ModelReviewSchema } });
});

test("runner no acredita truncamiento, error, tools inesperadas o salida sin schema", async () => {
	for (const problem of ["max_tokens", "contradictory", "aborted", "declaration", "tool", "error", "schema"]) {
		const query = () => (async function* () {
			if (problem === "tool") yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "not-executed" } }] } };
			if (problem === "declaration") yield { type: "system", subtype: "init", tools: ["Bash"] };
			yield { type: "result", subtype: problem === "error" ? "error_during_execution" : "success", is_error: problem === "error", stop_reason: problem === "max_tokens" || problem === "contradictory" ? "max_tokens" : "end_turn", terminal_reason: problem === "contradictory" ? "completed" : problem === "aborted" ? "aborted_streaming" : undefined, structured_output: problem === "schema" ? { fake: true } : { verdict: "pass", findings: [] } };
		})();
		assert.equal((await runReadonlyGhaReview({ material: "fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query })).conclusion, "failure");
	}
});

test("producer usa Git temporal: SHA trusted separado, merge-base único y diff completo sin mover HEAD", async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "omi-review-material-"))); t.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0" } }).trim();
	git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
	await writeFile(join(root, "app.ts"), "export const value = 1;\n"); git("add", "--", "app.ts"); git("commit", "-m", "feat: base"); const baseSha = git("rev-parse", "HEAD");
	git("switch", "-c", "work"); await writeFile(join(root, "app.ts"), "export const value = 2;\n"); git("commit", "-am", "fix: value"); const headSha = git("rev-parse", "HEAD");
	git("switch", "main"); const prRoot = join(root, "pr-checkout"); git("worktree", "add", "--detach", prRoot, headSha);
	const context = { repo, pr: 42, headSha, workflowSha: baseSha, correlationId, runId: 1001, runAttempt: 1 };
	const inspection = await inspectReviewSubject(context, async () => ({ number: 42, state: "open", draft: true, head: { sha: headSha, ref: "work", repo: { full_name: repo } }, base: { sha: baseSha, ref: "main", repo: { full_name: repo } }, merged: false, merge_commit_sha: null }));
	const material = await prepareReviewMaterial({ trustedRoot: root, prRoot, inspection });
	assert.equal(material.metadata.materialComplete, true); assert.equal(material.metadata.diffBaseSha, baseSha); assert.equal(material.metadata.fileCount, 1);
	assert.match(material.prompt, /value = 1/); assert.match(material.prompt, /value = 2/);
	assert.equal(material.metadata.materialHash, createHash("sha256").update(material.prompt).digest("hex")); assert.equal(git("rev-parse", "HEAD"), baseSha); assert.notEqual(headSha, baseSha);
	await assert.rejects(prepareReviewMaterial({ trustedRoot: root, prRoot, inspection: { ...inspection, workflowSha: headSha } }));
	for (const [index, path] of [".claude/.credentials.json", ".git-credentials", ".docker/config.json", ".aws/credentials", ".config/gh/hosts.yml"].entries()) {
		const credentialRoot = join(root, `credential-fixture-${index}`); git("worktree", "add", "--detach", credentialRoot, headSha);
		await mkdir(join(credentialRoot, path, ".."), { recursive: true }); await writeFile(join(credentialRoot, path), "fixture-not-a-real-credential");
		git("-C", credentialRoot, "add", "--", path); git("-C", credentialRoot, "commit", "-m", "test: fixture credentials"); const credentialHead = git("-C", credentialRoot, "rev-parse", "HEAD");
		const protectedMaterial = await prepareReviewMaterial({ trustedRoot: root, prRoot: credentialRoot, inspection: { ...inspection, headSha: credentialHead } });
		assert.equal(protectedMaterial.metadata.materialComplete, false, `No enviar credenciales del path ${path}`);
		assert.equal(protectedMaterial.prompt.includes("fixture-not-a-real-credential"), false, "El payload preparado tampoco contiene valores del archivo sensible");
		assert.equal(buildReviewArtifact(protectedMaterial.metadata, JSON.stringify({ verdict: "pass", findings: [] }), "success").state, "incomplete");
	}
});

test("material incompleto o demasiado grande nunca se ofrece al modelo ni acredita pass", async () => {
	const incomplete = { ...metadata(), materialComplete: false, fileCount: 2000 };
	assert.equal(buildReviewArtifact(incomplete, JSON.stringify({ verdict: "pass", findings: [] }), "success").state, "incomplete");
	let calls = 0; const query = () => { calls++; return (async function* () {})(); };
	assert.equal((await runReadonlyGhaReview({ material: "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 1), cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query })).conclusion, "failure"); assert.equal(calls, 0);
});

test("workflow: el contexto runner sólo aparece dentro de steps; en el env de un job GitHub invalida el archivo entero", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	// GitHub no ofrece `runner` en jobs.<id>.env: el archivo no valida y cada push deja un run fallido.
	const offending: string[] = []; let jobEnv = false;
	for (const line of workflow.split("\n")) {
		const indent = line.length - line.trimStart().length;
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		if (indent <= 4) jobEnv = /^ {4}env:\s*$/.test(line);
		else if (jobEnv && /\$\{\{\s*runner\./.test(line)) offending.push(line.trim());
	}
	assert.deepEqual(offending, []);
});

test("workflow: una expresión sin comillas no lleva ' #': YAML lo toma como comentario y corta la expresión", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	const offending = workflow.split("\n").filter((line) => {
		const value = /^\s*(?:- )?[\w.-]+:\s+(.*)$/.exec(line)?.[1];
		if (!value || /^["'|>]/.test(value)) return false;
		return [...value.matchAll(/\$\{\{(.*?)(?:\}\}|$)/g)].some((match) => match[1]!.includes(" #"));
	}).map((line) => line.trim().slice(0, 40));
	assert.deepEqual(offending, []);
});

test("el tope del material de review es 300000 bytes y el runner lo comparte", async () => {
	assert.equal(MAX_REVIEW_MATERIAL_BYTES, 300000);
	let calls = 0; const query = () => { calls++; return (async function* () {})(); };
	await runReadonlyGhaReview({ material: "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 1), cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query }); assert.equal(calls, 0);
	await runReadonlyGhaReview({ material: "x".repeat(150000), cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query }); assert.equal(calls, 1, "130 KB ya no se rechaza");
});

// #174: el reviewer de la ruta correlacionada lee el repo del PR (Read, Grep y Glob) y nada más.
/** Un checkout de prueba (`.omi-review-pr`) con lo que el reviewer puede y no puede ver, y un `secret.txt` afuera, al lado. */
async function checkoutFixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "omi-review-readonly-"))); t.after(() => rm(root, { recursive: true, force: true }));
	const checkout = join(root, ".omi-review-pr");
	for (const directory of ["src", "config", ".git"]) await mkdir(join(checkout, directory), { recursive: true });
	for (const [path, content] of Object.entries({ "src/app.ts": "export const a = 1;\n", ".env": "TOKEN=fixture\n", ".env.example": "TOKEN=\n", "config/id_rsa": "fixture-key", "src/.npmrc": "fixture", ".git/config": "[core]\n", ".git/.npmrc": "fixture", "../secret.txt": "afuera\n" })) await writeFile(join(checkout, path), content);
	await symlink(join(root, "secret.txt"), join(checkout, "link-out.txt")); await symlink("src/app.ts", join(checkout, "link-in.ts"));
	return { root, checkout };
}
/** Las opciones con las que el runner lanza al SDK para ese checkout. */
async function sdkOptions(cwd: string): Promise<Options> {
	let captured: Options | undefined;
	const query = (input: { prompt: string; options: Options }) => { captured = input.options; return (async function* () { yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] } }; })(); };
	await runReadonlyGhaReview({ material: "Diff completo fixture", cwd, model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query });
	assert.ok(captured); return captured;
}

test("el reviewer lee con Read, Grep y Glob sólo dentro del checkout del PR: canUseTool y el hook rechazan rutas de afuera, symlinks que salen, archivos sensibles, .git y cualquier otra tool", async (t) => {
	const { root, checkout } = await checkoutFixture(t), options = await sdkOptions(checkout), signal = AbortSignal.timeout(1000);
	const decide = (name: string, input: Record<string, unknown>) => options.canUseTool!(name, input, { signal, toolUseID: "tool1", requestId: "request1" });
	const hook = (name: string, input: unknown) => options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: "tool1" } as never, "tool1", { signal });
	assert.equal(options.cwd, checkout, "cwd es el checkout del PR: Grep y Glob sin path buscan ahí"); assert.deepEqual(options.settingSources, [], "el PR no aporta su CLAUDE.md ni sus settings");
	assert.equal(options.hooks!.PreToolUse![0]!.onFailure, "block", "un hook que falla bloquea la tool");
	const allowed: [string, Record<string, unknown>][] = [
		["Read", { file_path: join(checkout, "src/app.ts") }], ["Read", { file_path: "src/app.ts" }], ["Read", { file_path: join(checkout, ".env.example") }], ["Read", { file_path: join(checkout, "link-in.ts") }],
		["Grep", { pattern: "export" }], ["Grep", { pattern: "export", path: "src", glob: "*.ts" }], ["Grep", { pattern: "a", path: checkout }], ["Glob", { pattern: "**/*.ts" }], ["Glob", { pattern: "*.ts", path: join(checkout, "src") }],
		// Patrones con llaves que quedan adentro, y `.github` y `.gitignore`, que no son `.git`.
		["Glob", { pattern: "{src,config}/**/*.ts" }], ["Glob", { pattern: "src/{a,b}.ts" }], ["Glob", { pattern: ".github/{workflows,actions}/**" }], ["Glob", { pattern: "**/.gitignore" }], ["Grep", { pattern: "x", glob: "*.{ts,tsx}" }],
		["StructuredOutput", { verdict: "pass", findings: [] }],
	];
	const denied: [string, Record<string, unknown>][] = [
		// Afuera del checkout: arriba, absoluta, y un symlink que sale (se resuelve con realpath antes de comparar).
		["Read", { file_path: join(root, "secret.txt") }], ["Read", { file_path: "../secret.txt" }], ["Read", { file_path: "/etc/hostname" }], ["Read", { file_path: join(checkout, "link-out.txt") }], ["Read", { file_path: "~/secret.txt" }],
		// Sensibles, .git y lo que no se puede resolver.
		["Read", { file_path: join(checkout, ".env") }], ["Read", { file_path: ".env" }], ["Read", { file_path: join(checkout, "config/id_rsa") }], ["Read", { file_path: join(checkout, "src/.npmrc") }], ["Read", { file_path: join(checkout, ".git/config") }],
		["Read", { file_path: join(checkout, "no-existe.ts") }], ["Read", {}], ["Read", { file_path: 5 }], ["Read", { file_path: "" }],
		["Grep", { pattern: "x", path: root }], ["Grep", { pattern: "x", path: "/" }], ["Grep", { pattern: "x", path: join(checkout, ".git") }], ["Grep", { pattern: "x", path: join(checkout, "link-out.txt") }], ["Grep", { pattern: "x", glob: "../*" }], ["Grep", { pattern: "x", path: 7 }],
		["Glob", { pattern: "../*" }], ["Glob", { pattern: "/etc/*" }], ["Glob", { pattern: "~/*" }], ["Glob", { pattern: "{..,a}/*" }], ["Glob", { pattern: "*", path: root }], ["Glob", {}],
		// `.git` en un patrón, sin `path`: la ruta no lo nombra, el patrón sí. También dentro de una llave.
		["Glob", { pattern: ".git/**" }], ["Glob", { pattern: "**/.git/**" }], ["Glob", { pattern: "./.git/*" }], ["Grep", { pattern: "x", glob: ".git/**" }], ["Grep", { pattern: "x", glob: "**/.git/*" }],
		["Glob", { pattern: "{.git,src}/**" }], ["Glob", { pattern: "{src,.git}/**" }], ["Grep", { pattern: "x", glob: "{.git,src}/**" }],
		// Una ruta absoluta, `~` o `..` dentro de una llave, al principio de una alternativa.
		["Glob", { pattern: "{/etc,src}/*" }], ["Glob", { pattern: "{src,/etc}/*" }], ["Glob", { pattern: "**/{,/etc}/*" }], ["Glob", { pattern: "{~,src}/*" }], ["Glob", { pattern: "{C:/Windows,src}/*" }], ["Glob", { pattern: "{src,../x}/*" }], ["Grep", { pattern: "x", glob: "{/etc,src}/*" }],
		// Lo que una llave arma al concatenar con lo que la rodea, y una llave que no se puede expandir.
		["Glob", { pattern: ".{.,x}/*" }], ["Glob", { pattern: ".g{i,}t/**" }], ["Glob", { pattern: "{{/etc,a},b}/*" }], ["Glob", { pattern: "{src,lib/*" }], ["Glob", { pattern: "{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}/*" }],
		// Cualquier otra tool, y una salida estructurada que no cumple el schema.
		["Bash", { command: "cat .env" }], ["Write", { file_path: join(checkout, "x") }], ["Edit", {}], ["WebFetch", { url: "https://example.com" }], ["mcp__github__get_file", {}], ["StructuredOutput", { fake: true }],
	];
	for (const [name, input] of allowed) {
		assert.equal((await decide(name, input))?.behavior, "allow", `${name} ${JSON.stringify(input)}`);
		assert.deepEqual(await hook(name, input), { continue: true }, `hook ${name} ${JSON.stringify(input)}`);
	}
	for (const [name, input] of denied) {
		assert.equal((await decide(name, input))?.behavior, "deny", `${name} ${JSON.stringify(input)}`);
		const out = await hook(name, input) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string } };
		assert.deepEqual([out.hookSpecificOutput?.hookEventName, out.hookSpecificOutput?.permissionDecision], ["PreToolUse", "deny"], `hook ${name} ${JSON.stringify(input)}`);
	}
	// Un checkout que no se puede resolver no deja leer nada.
	const lost = await sdkOptions(join(root, "no-existe"));
	assert.equal((await lost.canUseTool!("Read", { file_path: join(checkout, "src/app.ts") }, { signal, toolUseID: "tool1", requestId: "request1" }))?.behavior, "deny");
});

test("el workflow aparta .git del checkout mientras corre el reviewer y lo devuelve después: sin .git adentro, ninguna búsqueda lo alcanza", async (t) => {
	const { checkout } = await checkoutFixture(t), exists = (path: string) => lstat(path).then(() => true, () => false);
	await hideGit(checkout);
	assert.equal(await exists(join(checkout, ".git")), false, "no queda .git adentro del checkout"); assert.equal(await exists(hiddenGit(checkout)), true);
	assert.ok(!hiddenGit(checkout).startsWith(`${checkout}/`), "queda afuera del checkout, donde el reviewer no lee");
	assert.equal(await exists(join(checkout, "src/app.ts")), true, "el resto del checkout sigue ahí");
	await restoreGit(checkout);
	assert.equal(await readFile(join(checkout, ".git/config"), "utf8"), "[core]\n", "vuelve con lo que tenía"); assert.equal(await exists(hiddenGit(checkout)), false);
	await restoreGit(checkout);
	assert.equal(await exists(join(checkout, ".git")), true, "sin nada apartado no hace nada");
	// Sin `.git` que apartar, el review no corre: no hay un checkout de un PR.
	await assert.rejects(hideGit(join(checkout, "src")));
});

test("el runner deja que el reviewer use Read, Grep y Glob, pero una tool declarada o usada fuera de esa lista no acredita", async () => {
	const conclusion = async (declared: string[], used: string[]) => {
		const query = () => (async function* () {
			yield { type: "system", subtype: "init", tools: [...declared, "StructuredOutput"] };
			for (const name of used) yield { type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } };
			yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] } };
		})();
		return (await runReadonlyGhaReview({ material: "fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query })).conclusion;
	};
	assert.equal(await conclusion(["Read", "Grep", "Glob"], ["Read", "Grep", "Glob", "StructuredOutput"]), "success");
	for (const [declared, used] of [[["Read"], ["Bash"]], [["Read", "Bash"], []], [["Read"], ["Write"]], [["Read"], ["WebFetch"]]] as const) assert.equal(await conclusion([...declared], [...used]), "failure", `${declared} / ${used}`);
});

test("antes de correr al reviewer el workflow saca del checkout los archivos sensibles y los symlinks que salen de él, y no toca .git ni lo de afuera", async (t) => {
	const { root, checkout } = await checkoutFixture(t);
	// Un symlink a nada, uno a un archivo sensible, uno a .git y uno a una carpeta de afuera.
	await symlink(join(root, "nada"), join(checkout, "roto")); await symlink(".env", join(checkout, "link-env")); await symlink(".git/config", join(checkout, "to-git")); await symlink(root, join(checkout, "dir-out"));
	const exists = (path: string) => lstat(join(checkout, path)).then(() => true, () => false);
	assert.equal(await sanitizeCheckout(checkout), 8);
	for (const gone of [".env", "config/id_rsa", "src/.npmrc", "link-out.txt", "roto", "link-env", "to-git", "dir-out"]) assert.equal(await exists(gone), false, gone);
	for (const kept of ["src/app.ts", ".env.example", "link-in.ts", ".git/config", ".git/.npmrc"]) assert.equal(await exists(kept), true, kept);
	assert.equal(await readlink(join(checkout, "link-in.ts")), "src/app.ts", "un symlink que queda adentro se conserva");
	assert.equal(await readFile(join(root, "secret.txt"), "utf8"), "afuera\n", "lo de afuera no se toca");
	assert.equal(await sanitizeCheckout(checkout), 0, "la segunda pasada no encuentra nada");
});

// #179: cuando el reviewer no termina, el motivo, los turnos y la duración quedan a la vista (el log del paso y el artefacto), sin texto del PR ni del modelo.
type FakeStream = AsyncIterableIterator<unknown> & { close(): void };
/** Un stream del SDK simulado: emite `events` y después termina, tira o no responde nunca. `log` anota `close` y `return`; `returning` es lo que tarda el proceso en terminar. */
function sdkStream(events: unknown[], end: "end" | "hang" | "throw", log: string[] = [], returning?: () => Promise<unknown>): FakeStream {
	let index = 0;
	const stream: FakeStream = {
		[Symbol.asyncIterator]: () => stream,
		next: async () => {
			if (index < events.length) return { done: false as const, value: events[index++] };
			if (end === "throw") throw new Error("SENTINEL-boom");
			if (end === "hang") return new Promise<never>(() => {});
			return { done: true as const, value: undefined };
		},
		return: async () => { log.push("return"); await returning?.(); return { done: true as const, value: undefined }; },
		close: () => { log.push("close"); },
	};
	return stream;
}
const BASE = { material: "Diff completo fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", env: {} } as const;
const PASS = { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] } };
const said = (id: string, ...blocks: unknown[]) => ({ type: "assistant", message: { id, content: blocks } });
const reads = (name: string) => ({ type: "tool_use", name, input: {} });
/** Corre al runner con un SDK que emite `events` y termina. */
const review = (events: unknown[], over: Partial<ReadonlyReviewOptions> = {}) => runReadonlyGhaReview({ ...BASE, signal: AbortSignal.timeout(5000), query: () => sdkStream(events, "end"), ...over });
const exists = (path: string) => lstat(path).then(() => true, () => false);
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("el runner dice por qué no terminó: un caso por motivo, sin salida y con el tope", async () => {
	const stopped = (subtype: string, over: Record<string, unknown> = {}) => ({ type: "result", subtype, is_error: true, ...over });
	const cases: [string, unknown[], string][] = [
		["declaración fuera de la lista", [{ type: "system", subtype: "init", tools: ["Read", "Bash"] }, PASS], "undeclared_tool"],
		["tool_use fuera de la lista", [said("m1", reads("Bash")), PASS], "tool_denied"],
		["aborted_streaming", [{ ...PASS, terminal_reason: "aborted_streaming" }], "aborted"],
		["error_max_turns", [stopped("error_max_turns", { num_turns: 80, stop_reason: "tool_use" })], "max_turns"],
		["stop truncado", [{ ...PASS, stop_reason: "max_tokens" }], "incomplete_stop"],
		["stop contradictorio", [{ ...PASS, stop_reason: "max_tokens", terminal_reason: "completed" }], "incomplete_stop"],
		["salida inválida", [{ ...PASS, structured_output: { fake: true } }], "schema"],
		["reintentos de salida estructurada agotados", [stopped("error_max_structured_output_retries")], "schema"],
		["error_during_execution", [stopped("error_during_execution")], "sdk_error"],
		["subtipo desconocido", [stopped("algo_nuevo")], "sdk_error"],
		["success con is_error", [{ ...PASS, is_error: true }], "sdk_error"],
		["stream sin resultado", [], "sdk_error"],
	];
	for (const [name, events, reason] of cases) {
		const result = await review(events);
		assert.equal(result.conclusion, "failure", name); assert.equal(result.reason, reason, name); assert.equal(result.structuredOutput, "", name); assert.equal(result.maxTurns, MAX_REVIEW_TURNS, name); assert.equal(result.sdkStopped, true, name);
	}
	// Una excepción del SDK, al lanzarlo o a mitad del stream: sdk_error, y su texto no llega al resultado.
	const thrown = await review([], { query: () => { throw new Error("SENTINEL-sync"); } });
	assert.equal(thrown.reason, "sdk_error"); assert.ok(!("turns" in thrown), "sin stream no se inventan turnos");
	const midway = await review([], { query: () => sdkStream([said("m1", reads("Read"))], "throw") });
	assert.equal(midway.reason, "sdk_error"); assert.equal(midway.turns, 1);
	for (const result of [thrown, midway]) assert.ok(!JSON.stringify(result).includes("SENTINEL"));
	// Un éxito no trae motivo y sí la salida, los turnos y el tope.
	const success = await review([said("m1", reads("Read")), { ...PASS, num_turns: 41 }]);
	assert.equal(success.conclusion, "success"); assert.ok(!("reason" in success)); assert.equal(success.turns, 41); assert.equal(success.maxTurns, MAX_REVIEW_TURNS); assert.equal(success.structuredOutput, JSON.stringify(PASS.structured_output));
	// Una ruta ya vencida ni lanza el SDK.
	let launched = 0;
	const late = await review([PASS], { signal: AbortSignal.abort(), query: () => { launched++; return sdkStream([PASS], "end"); } });
	assert.deepEqual([late.reason, launched], ["aborted", 0]);
	assert.equal((await review([PASS], { material: "" })).reason, "sdk_error");
});

test("cuando fallan varias cosas a la vez manda la causa más grave: declaración, tool, aborto, turnos, stop y schema", async () => {
	const exhausted = { type: "result", subtype: "error_max_turns", is_error: true, terminal_reason: "aborted_streaming", num_turns: 80 };
	const declared = { type: "system", subtype: "init", tools: ["Bash"] }, used = said("m1", reads("Bash"));
	assert.equal((await review([declared, used, exhausted])).reason, "undeclared_tool", "la declaración gana a la tool usada");
	assert.equal((await review([used, exhausted])).reason, "tool_denied", "la tool gana al aborto y a los turnos");
	assert.equal((await review([exhausted])).reason, "aborted", "el aborto gana a los turnos");
	assert.equal((await review([{ ...exhausted, terminal_reason: undefined }])).reason, "max_turns");
	assert.equal((await review([{ ...PASS, stop_reason: "max_tokens", structured_output: { fake: true } }])).reason, "incomplete_stop", "en un éxito aparente, el stop incompleto gana al schema");
	assert.equal((await review([PASS], { signal: AbortSignal.abort() })).reason, "aborted");
});

test("los turnos: num_turns (cero incluido) o los ids distintos de mensaje, sin inventar y sin recortar", async () => {
	const assistant = (id: string | undefined, ...blocks: unknown[]) => ({ type: "assistant", message: { ...(id === undefined ? {} : { id }), content: blocks } });
	const error = (over: Record<string, unknown> = {}) => ({ type: "result", subtype: "error_during_execution", is_error: true, ...over });
	assert.equal((await review([error({ num_turns: 0 })])).turns, 0);
	assert.equal((await review([error({ num_turns: 12 })])).turns, 12);
	// El conteo supera el tope: se conserva, y el tope sigue siendo el del runner.
	const over = await review([{ type: "result", subtype: "error_max_turns", is_error: true, num_turns: MAX_REVIEW_TURNS + 1 }]);
	assert.deepEqual([over.reason, over.turns, over.maxTurns], ["max_turns", MAX_REVIEW_TURNS + 1, MAX_REVIEW_TURNS]);
	// Sin num_turns válido: cada id cuenta una vez, aunque llegue en varios eventos, y una tool fuera de la lista en un bloque posterior del mismo id se detecta.
	for (const invalid of [undefined, -1, 1.5, "7", null]) {
		const result = await review([assistant("a", { type: "text" }), assistant("a", reads("Read")), assistant("b", reads("Grep")), error({ num_turns: invalid })]);
		assert.deepEqual([result.reason, result.turns], ["sdk_error", 2], `num_turns ${String(invalid)}`);
	}
	const sneaky = await review([assistant("a", { type: "text" }), assistant("a", reads("Bash")), PASS]);
	assert.deepEqual([sneaky.reason, sneaky.turns, sneaky.toolsObserved], ["tool_denied", 1, 1]);
	// Un evento sin id válido y sin num_turns: no se sabe cuántos fueron.
	for (const id of [undefined, "", 5]) {
		const result = await review([assistant(id as string | undefined, reads("Read")), assistant("b"), error()]);
		assert.ok(!("turns" in result), `id ${String(id)}`);
	}
	// Un stream que no dijo nada: cero mensajes vistos.
	assert.equal((await review([])).turns, 0);
	// La duración sale del reloj del host, no del SDK.
	const ticks = [1_000, 613_400];
	assert.equal((await review([PASS], { now: () => ticks.shift() ?? 613_400 })).durationSeconds, 612);
});

test("un abort corta aunque la próxima lectura del SDK no responda: cierra el stream y espera, con tope, a que su proceso termine", async () => {
	const controller = new AbortController(), log: string[] = [];
	setTimeout(() => controller.abort(), 15);
	const started = Date.now();
	const result = await review([], { signal: controller.signal, exitWaitMs: 20, query: () => sdkStream([said("m1", reads("Read")), said("m1", { type: "text" }), said("m2")], "hang", log, () => new Promise(() => {})) });
	assert.deepEqual([result.reason, result.turns, result.sdkStopped], ["aborted", 2, false]);
	assert.deepEqual(log, ["close", "return"]); assert.ok(Date.now() - started < 3000, "no espera indefinidamente a un proceso que no termina");
	// Un error al cerrar no tapa la causa ya detectada.
	const stream = sdkStream([{ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 80 }], "end");
	stream.close = () => { throw new Error("SENTINEL-close"); }; stream.return = async () => { throw new Error("SENTINEL-return"); };
	const closing = await review([], { query: () => stream });
	assert.equal(closing.reason, "max_turns"); assert.equal(closing.sdkStopped, false, "un return que falla no confirma nada"); assert.ok(!JSON.stringify(closing).includes("SENTINEL"));
	// El runner no devuelve el control hasta que el proceso del SDK terminó.
	let exited = false;
	const waited = await review([], { query: () => sdkStream([PASS], "end", [], async () => { await delay(40); exited = true; }) });
	assert.equal(waited.conclusion, "success"); assert.equal(exited, true); assert.equal(waited.sdkStopped, true);
});

test("el runner confirma que el SDK se detuvo sólo si el return() del iterador del bucle terminó bien dentro del tope; si no, sdkStopped es false", async () => {
	const stopped = async (query: ReadonlyReviewQuery) => (await review([], { query, exitWaitMs: 40 })).sdkStopped;
	const finished = { done: true as const, value: undefined };
	// El bucle usa el iterador, y es el suyo el que se cierra (no un `return` suelto del stream).
	const log: string[] = [];
	const separate: ReturnType<ReadonlyReviewQuery> = { [Symbol.asyncIterator]: () => ({ next: async () => finished, return: async () => { log.push("iterator.return"); return finished; } }), close: () => { log.push("close"); } };
	assert.equal(await stopped(() => separate), true); assert.deepEqual(log, ["close", "iterator.return"]);
	// Sin `return`, con un `return` que falla o que no termina a tiempo: no se sabe.
	assert.equal(await stopped(() => ({ [Symbol.asyncIterator]: () => ({ next: async () => finished }) })), false, "sin return");
	assert.equal(await stopped(() => sdkStream([PASS], "end", [], async () => { throw new Error("SENTINEL-return"); })), false, "return que falla");
	assert.equal(await stopped(() => sdkStream([PASS], "end", [], () => delay(400))), false, "return que tarda más que el tope");
	assert.equal(await stopped(() => sdkStream([PASS], "end", [], () => delay(5))), true, "return que termina dentro del tope");
	// Sin SDK lanzado no hay proceso que esperar.
	assert.equal((await review([], { query: () => { throw new Error("SENTINEL-sync"); } })).sdkStopped, true);
	assert.equal((await review([PASS], { signal: AbortSignal.abort() })).sdkStopped, true); assert.equal((await review([PASS], { material: "" })).sdkStopped, true);
});

test("un resultado que llegó a tiempo no se descarta porque el plazo venza mientras se cierra el SDK; uno cortado antes de terminar sí es aborted", async () => {
	const controller = new AbortController();
	const late = await review([], { signal: controller.signal, query: () => sdkStream([{ ...PASS, num_turns: 12 }], "end", [], async () => { controller.abort(); await delay(5); }) });
	assert.deepEqual([late.conclusion, late.turns, "reason" in late, late.sdkStopped], ["success", 12, false, true]);
	const cutBefore = new AbortController(); setTimeout(() => cutBefore.abort(), 10);
	const early = await review([], { signal: cutBefore.signal, query: () => sdkStream([said("m1")], "hang") });
	assert.equal(early.reason, "aborted");
});

test("el prompt anuncia el tiempo que queda redondeado hacia abajo, con segundos por debajo del minuto, y nada si no se sabe", () => {
	const announced = (ms?: number) => reviewSystemPrompt(ms).split("\n").find((line) => line.startsWith("Límites:"))!.split(", y lo que ocurra primero")[0]!;
	const turns = `Límites: tenés como máximo ${MAX_REVIEW_TURNS} turnos`;
	for (const [ms, expected] of [[13 * 60_000 + 30_000, " y unos 13 minutos en total"], [60_000, " y unos 1 minuto en total"], [119_999, " y unos 1 minuto en total"], [59_999, " y unos 59 segundos en total"], [5_000, " y unos 5 segundos en total"],
		[1_000, " y unos 1 segundo en total"], [999, " y menos de un segundo en total"], [1, " y menos de un segundo en total"], [undefined, ""], [0, ""], [-5, ""], [Number.NaN, ""]] as const) assert.equal(announced(ms), turns + expected, String(ms));
});

test("el stderr del SDK sigue descartado y el resultado no lleva texto del modelo", async () => {
	let captured: Options | undefined;
	const result = await review([said("m1", { type: "text", text: "SENTINEL-modelo" }), { ...PASS, result: "SENTINEL-texto", errors: ["SENTINEL-error"] }], { query: ({ options }) => { captured = options; return sdkStream([said("m1", { type: "text", text: "SENTINEL-modelo" }), { ...PASS, result: "SENTINEL-texto" }], "end"); } });
	assert.equal(captured?.stderr?.("SENTINEL-stderr"), undefined);
	assert.ok(!JSON.stringify({ ...result, structuredOutput: "" }).includes("SENTINEL"));
});

test("una lectura que la política deniega queda bloqueada pero no cambia lo que se acredita ni tapa el motivo; una tool fuera de la lista sí", async (t) => {
	const { checkout } = await checkoutFixture(t), signal = AbortSignal.timeout(2000);
	const verdicts: string[] = [];
	const probing = (final: unknown[]): ReadonlyReviewQuery => ({ options }) => (async function* () {
		for (const file of [join(checkout, "no-existe.ts"), join(checkout, ".env"), join(checkout, "link-out.txt"), join(checkout, ".git/config"), "~/.claude/.credentials.json", "/etc/hostname", ""]) {
			verdicts.push((await options.canUseTool!("Read", { file_path: file }, { signal, toolUseID: "tool1", requestId: "request1" }))?.behavior ?? "none");
			const hooked = await options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: file }, tool_use_id: "tool1" } as never, "tool1", { signal }) as { hookSpecificOutput?: { permissionDecision?: string } };
			verdicts.push(hooked.hookSpecificOutput?.permissionDecision ?? "allow");
		}
		yield* final;
	})();
	const passed = await review([], { cwd: checkout, query: probing([PASS]) });
	assert.equal(passed.conclusion, "success", "las lecturas denegadas no impiden acreditar un resultado válido"); assert.equal(passed.toolsObserved, 0);
	assert.deepEqual([...new Set(verdicts)], ["deny"]); assert.equal(verdicts.length, 14, "todas se bloquearon, por canUseTool y por el hook");
	const exhausted = await review([], { cwd: checkout, query: probing([{ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 80 }]) });
	assert.equal(exhausted.reason, "max_turns", "una lectura denegada no tapa el motivo real");
	// Una entrada mal formada y un StructuredOutput inválido que se corrige al reintentar tampoco cuentan como falla.
	const retried = await review([], { cwd: checkout, query: ({ options }) => (async function* () {
		for (const [name, input] of [["Read", {}], ["Grep", { pattern: "x", glob: 5 }], ["Glob", { pattern: "{a,b" }], ["StructuredOutput", { fake: true }]] as const) assert.equal((await options.canUseTool!(name, { ...input }, { signal, toolUseID: "tool1", requestId: "request1" }))?.behavior, "deny");
		assert.equal((await options.canUseTool!("StructuredOutput", { verdict: "pass", findings: [] }, { signal, toolUseID: "tool1", requestId: "request1" }))?.behavior, "allow");
		yield PASS;
	})() });
	assert.equal(retried.conclusion, "success");
	// Una tool que no es de las tres sí hace fallar, aunque llegue un pass.
	assert.equal((await review([said("m1", reads("Bash")), PASS], { cwd: checkout })).reason, "tool_denied");
});

test("el prompt dice el tope de turnos, el tiempo que queda y cómo trabajar; un diff de 36 archivos llega íntegro y puede terminar con más de 30 turnos", async () => {
	const material = Array.from({ length: 36 }, (_, file) => `diff --git a/src/f${file}.ts b/src/f${file}.ts\n--- a/src/f${file}.ts\n+++ b/src/f${file}.ts\n@@ -1 +1 @@\n-export const v = ${file};\n+export const v = ${file + 1};\n`).join("");
	assert.ok(Buffer.byteLength(material) < MAX_REVIEW_MATERIAL_BYTES);
	let captured: Options | undefined, prompt = "";
	const events = [{ type: "system", subtype: "init", tools: [...READ_TOOLS, "StructuredOutput"] }, ...Array.from({ length: 45 }, (_, turn) => said(`m${turn}`, reads(READ_TOOLS[turn % 3]!))), { ...PASS, num_turns: 46 }];
	const result = await review([], { material, remainingMs: 13 * 60_000 + 30_000, query: (input) => { captured = input.options; prompt = input.prompt; return sdkStream(events, "end"); } });
	assert.equal(prompt, material, "el diff llega entero"); assert.equal(MAX_REVIEW_TURNS, 80); assert.equal(captured?.maxTurns, MAX_REVIEW_TURNS);
	const system = String(captured?.systemPrompt);
	for (const wanted of [`${MAX_REVIEW_TURNS} turnos`, "13 minutos", "lo que ocurra primero", "Revisá primero todo el diff", "duda concreta", "último turno", "sin esperar a agotar los turnos ni el tiempo", "verdict unknown", SEVERITY_CRITERIA]) assert.ok(system.includes(wanted), wanted);
	assert.deepEqual(captured?.tools, ["Read", "Grep", "Glob"]); assert.equal(captured?.effort, "xhigh"); assert.deepEqual(captured?.outputFormat, { type: "json_schema", schema: { ...ModelReviewSchema } });
	// El cableado, no la duración real: con un SDK que completa después de más de 30 turnos, el reviewer termina.
	assert.deepEqual([result.conclusion, result.turns, result.maxTurns], ["success", 46, 80]); assert.ok(!("reason" in result));
	assert.ok(!reviewSystemPrompt().includes(" en total"), "sin tiempo conocido, el prompt sólo habla de turnos");
});

test("el motivo del contrato: recibo viejo válido, motivos y conteos en la lista cerrada, y lo que el host no acepta de la salida", () => {
	assert.equal(Value.Check(GhaReviewArtifactSchema, artifact()), true, "un recibo de antes sigue valiendo");
	const diagnosed = { ...artifact(), state: "error", verdict: "unknown", reason: "max_turns", turns: 81, maxTurns: 80, durationSeconds: 612 };
	assert.equal(Value.Check(GhaReviewArtifactSchema, diagnosed), true);
	for (const reason of REVIEW_REASONS) assert.equal(Value.Check(GhaReviewArtifactSchema, { ...diagnosed, reason }), true, reason);
	assert.deepEqual([...REVIEW_REASONS].sort(), ["aborted", "incomplete_stop", "max_turns", "revalidation", "schema", "sdk_error", "tool_denied", "undeclared_tool", "unknown_verdict"]);
	for (const bad of [{ reason: "texto libre del modelo" }, { reason: 5 }, { turns: -1 }, { turns: 1.5 }, { maxTurns: 0 }, { maxTurns: "80" }, { durationSeconds: -1 }, { turns: Number.MAX_SAFE_INTEGER + 1 }]) assert.equal(Value.Check(GhaReviewArtifactSchema, { ...diagnosed, ...bad }), false, JSON.stringify(bad));
	const done = JSON.stringify({ verdict: "pass", findings: [] }), diagnostics = { reason: "max_turns", turns: 81, maxTurns: 80, durationSeconds: 612 };
	// Un review que no terminó: el motivo y los conteos del host, y nunca un `state` complete.
	const failed = buildReviewArtifact(metadata(), "", "failure", diagnostics);
	assert.deepEqual(failed, { ...artifact(), state: "error", verdict: "unknown", ...diagnostics }); assert.equal(Value.Check(GhaReviewArtifactSchema, failed), true);
	// Uno que terminó: los conteos sí, el motivo no.
	const passed = buildReviewArtifact(metadata(), done, "success", diagnostics);
	assert.deepEqual(passed, { ...artifact(), turns: 81, maxTurns: 80, durationSeconds: 612 });
	// Lo que no es de la forma del contrato se descarta campo por campo, y nada de eso llega del modelo.
	const junk = buildReviewArtifact(metadata(), done, "failure", { reason: "texto libre", turns: -1, maxTurns: 0, durationSeconds: 1.5 });
	assert.deepEqual(junk, { ...artifact(), state: "error", verdict: "unknown" });
	const fromModel = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [], reason: "max_turns", turns: 1 }), "success");
	assert.ok(!("turns" in fromModel)); assert.deepEqual([fromModel.state, fromModel.reason], ["incomplete", "schema"], "lo que el modelo agrega es una salida que el host no acepta");
	// Con el material incompleto el reviewer ni corrió: ni motivo ni conteos.
	assert.deepEqual(buildReviewArtifact({ ...metadata(), materialComplete: false }, done, "failure", diagnostics), { ...artifact(), materialComplete: false, state: "incomplete", verdict: "unknown" });
	// Lo que el reviewer dijo y el host no acepta: schema; un `unknown`: unknown_verdict.
	const rejected = (output: string) => buildReviewArtifact(metadata(), output, "success");
	for (const output of ["", "{broken", JSON.stringify({ verdict: "pass" }), JSON.stringify({ verdict: "findings", findings: [] }), JSON.stringify({ verdict: "pass", findings: [finding(), { ...finding(), message: "Otro con el mismo id" }] }), JSON.stringify({ verdict: "pass", findings: [{ ...finding(), path: "../x" }] })]) {
		const receipt = rejected(output); assert.deepEqual([receipt.state, receipt.reason], ["incomplete", "schema"], output);
		// Lo que el host rechaza no se publica: ni los hallazgos ni su texto.
		assert.deepEqual(receipt.findings, [], output); assert.ok(!JSON.stringify(receipt).includes(finding().message), output);
	}
	const unknown = rejected(JSON.stringify({ verdict: "unknown", findings: [] }));
	assert.deepEqual([unknown.state, unknown.verdict, unknown.reason], ["incomplete", "unknown", "unknown_verdict"]);
	assert.equal(Value.Check(GhaReviewArtifactSchema, unknown), true);
	// Un `unknown` con hallazgos tampoco los publica, y un review que no terminó tampoco publica lo que dijo el modelo.
	const unknownWithFindings = rejected(JSON.stringify({ verdict: "unknown", findings: [finding()] }));
	assert.deepEqual([unknownWithFindings.reason, unknownWithFindings.findings], ["unknown_verdict", []]);
	const notFinished = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "findings", findings: [finding()] }), "failure", { reason: "aborted" });
	assert.deepEqual([notFinished.state, notFinished.reason, notFinished.findings], ["error", "aborted", []]);
	// El que el host acepta sí publica sus hallazgos, deduplicados.
	const accepted = rejected(JSON.stringify({ verdict: "findings", findings: [finding(), finding(), finding("F2")] }));
	assert.deepEqual([accepted.state, accepted.verdict, accepted.findings.map((item) => item.id)], ["complete", "findings", ["F1", "F2"]]);
	// La línea del log: un código y números.
	assert.equal(reviewLine("Reviewer sin resultado", { reason: "max_turns", turns: 80, maxTurns: 80, durationSeconds: 612 }), "Reviewer sin resultado: max_turns (80 de 80 turnos, 612 s)");
	assert.equal(reviewLine("X", { reason: "max_turns", turns: 81, maxTurns: 80 }), "X: max_turns (80 de 80 turnos)", "con max_turns manda el tope");
	assert.equal(reviewLine("X", { reason: "max_turns", maxTurns: 80 }), "X: max_turns (80 de 80 turnos)");
	assert.equal(reviewLine("X", { reason: "sdk_error", turns: 0, maxTurns: 80 }), "X: sdk_error (0 de 80 turnos)", "cero turnos se muestra");
	assert.equal(reviewLine("X", { reason: "schema", turns: 90, maxTurns: 80 }), "X: schema (90 turnos)");
	assert.equal(reviewLine("X", { reason: "aborted", turns: 12 }), "X: aborted (12 turnos)", "sin tope, el conteo solo");
	assert.equal(reviewLine("X", { reason: "aborted", turns: 1, durationSeconds: 3 }), "X: aborted (1 turno, 3 s)");
	assert.equal(reviewLine("X", { reason: "aborted" }), "X: aborted", "sin conteo, sin sufijo"); assert.equal(reviewLine("X", {}), "X: sdk_error");
});

// La etapa `review` y `finish` sobre archivos privados de verdad, con el reloj, la señal, el runner, GitHub y Git inyectados.
const START = Date.UTC(2026, 0, 1);
const MARK = String(START / 1000);
const PASSED: ReadonlyReviewResult = { conclusion: "success", structuredOutput: JSON.stringify({ verdict: "pass", findings: [] }), toolsObserved: 0, usage: null, turns: 41, maxTurns: 80, durationSeconds: 300, sdkStopped: true };
async function stageFixture(t: TestContext, complete = true) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "omi-review-stage-"))); t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "private"), prRoot = join(root, ".omi-review-pr"), material = "Diff completo fixture";
	await mkdir(directory, { mode: 0o700 }); await mkdir(join(prRoot, "src"), { recursive: true }); await mkdir(join(prRoot, ".git"));
	await writeFile(join(prRoot, ".git/HEAD"), "ref: refs/heads/work\n"); await writeFile(join(prRoot, "src/app.ts"), "export const a = 1;\n");
	await writeFile(join(directory, "metadata.json"), JSON.stringify({ ...metadata(), materialHash: createHash("sha256").update(material).digest("hex"), materialComplete: complete }));
	if (complete) await writeFile(join(directory, "prompt.json"), material);
	return { root, directory, prRoot, trustedRoot: join(root, "trusted") };
}
type Fixture = Awaited<ReturnType<typeof stageFixture>>;
const saved = async (f: Fixture, name: string) => JSON.parse(await readFile(join(f.directory, name), "utf8")) as Record<string, unknown>;
function stageDeps(over: Partial<ReviewStageDeps> = {}) {
	const lines: string[] = [], signals: number[] = [], runs: ReadonlyReviewOptions[] = [];
	const deps: ReviewStageDeps = {
		now: () => START + 60_000, signal: (ms) => { signals.push(ms); return new AbortController().signal; }, stderr: (line) => { lines.push(line); },
		...over, run: async (input) => { runs.push(input); return over.run ? over.run(input) : PASSED; },
	};
	return { deps, lines, signals, runs };
}
/** Un reloj que va devolviendo `times` (ms desde START) y se queda en el último. */
const clock = (...times: number[]) => { let at = 0; return () => START + times[Math.min(at++, times.length - 1)]!; };
const pullOf = (over: Record<string, unknown> = {}) => ({ number: 42, state: "open", draft: false, head: { sha: head, ref: "work", repo: { full_name: repo } }, base: { sha: base, ref: "main", repo: { full_name: repo } }, merged: false, merge_commit_sha: null, ...over });
function finishDeps(f: Fixture, over: Partial<FinishStageDeps> = {}) {
	const lines: string[] = [];
	const deps: FinishStageDeps = { readPull: async () => pullOf(), git: async (root) => root === f.prRoot ? `${head}\n` : `${workflowSha}\n`, stderr: (line) => { lines.push(line); }, ...over };
	return { deps, lines };
}
const finish = (f: Fixture, deps: FinishStageDeps) => finishStage({ directory: f.directory, trustedRoot: f.trustedRoot, prRoot: f.prRoot }, deps);
const min = (minutes: number) => minutes * 60_000;

test("el plazo del reviewer son 17 minutos desde la marca de inicio del job, nunca más de 17 desde ahora, y sin marca válida no hay plazo", () => {
	assert.equal(REVIEW_BUDGET_MS, min(17));
	assert.equal(reviewDeadline(MARK, START + min(4)), START + min(17), "cuenta desde la marca, no desde ahora");
	assert.equal(reviewDeadline(String(START / 1000 + 3600), START), START + min(17), "una marca en el futuro no estira el plazo");
	assert.equal(reviewDeadline(String(START / 1000 - 3600), START), START - 3_600_000 + min(17), "una marca vieja deja el plazo vencido");
	for (const mark of [undefined, "", "abc", "-5", "1.5", "0", "1e9", " 12", "12 ", "9".repeat(30)]) assert.equal(reviewDeadline(mark, START), undefined, String(mark));
});

test("review: descuenta del plazo lo que gastó la preparación, aparta .git mientras el SDK corre y lo devuelve cuando su proceso terminó", async (t) => {
	const f = await stageFixture(t); let during: { git: boolean; hidden: boolean } | undefined, gitAtExit: boolean | undefined;
	// Cada lectura del reloj pasa 30 s a partir del minuto 4: el saneamiento y el resto del paso también gastan plazo.
	let ticks = 0; const now = () => START + min(4) + 30_000 * ticks++;
	const { deps, lines, signals, runs } = stageDeps({ now, run: async (input) => {
		during = { git: await exists(join(f.prRoot, ".git")), hidden: await exists(hiddenGit(f.prRoot)) };
		return runReadonlyGhaReview({ ...input, query: () => sdkStream([PASS], "end", [], async () => { await delay(30); gitAtExit = await exists(join(f.prRoot, ".git")); }) });
	} });
	assert.equal(await reviewStage({ directory: f.directory, prRoot: f.prRoot, env: { REVIEW_STARTED_AT: MARK } }, deps), true);
	const remaining = runs[0]!.remainingMs!;
	assert.ok(remaining > 0 && remaining < min(13), `descuenta la preparación: ${remaining}`); assert.deepEqual(signals, [remaining + 30_000], "una sola señal, creada antes del saneamiento: vence en el mismo plazo que anuncia el prompt");
	assert.equal(runs[0]!.cwd, f.prRoot); assert.equal(runs[0]!.material, "Diff completo fixture");
	assert.deepEqual(during, { git: false, hidden: true }, "sin .git adentro mientras corre");
	assert.equal(gitAtExit, false, ".git sigue apartado hasta que el proceso del SDK terminó");
	assert.equal(await readFile(join(f.prRoot, ".git/HEAD"), "utf8"), "ref: refs/heads/work\n"); assert.equal(await exists(hiddenGit(f.prRoot)), false);
	assert.deepEqual(lines, []);
	const result = await saved(f, "result.json");
	assert.deepEqual([result.conclusion, result.turns, result.maxTurns], ["success", 0, 80]); assert.ok(!("reason" in result));
});

test("review: un plazo vencido, antes o durante el saneamiento, es aborted sin lanzar el SDK; una marca inválida es sdk_error sin lanzarlo; una marca futura no estira el plazo", async (t) => {
	const stage = async (now: () => number, env: NodeJS.ProcessEnv) => {
		const f = await stageFixture(t), wired = stageDeps({ now });
		return { f, ...wired, ok: await reviewStage({ directory: f.directory, prRoot: f.prRoot, env }, wired.deps) };
	};
	const early = await stage(() => START + min(18), { REVIEW_STARTED_AT: MARK });
	assert.deepEqual([early.ok, early.runs.length, early.lines], [false, 0, ["Reviewer sin resultado: aborted"]]);
	assert.equal((await saved(early.f, "result.json")).reason, "aborted"); assert.equal(await exists(hiddenGit(early.f.prRoot)), false, "ni siquiera aparta .git");
	// El saneamiento y el apartado de .git se llevan lo que quedaba: se vuelve a comprobar y no se lanza el SDK.
	const during = await stage(clock(min(16), min(16) + 30_000, min(17) + 1_000), { REVIEW_STARTED_AT: MARK });
	assert.deepEqual([during.ok, during.runs.length, during.lines], [false, 0, ["Reviewer sin resultado: aborted"]]);
	assert.equal(await exists(join(during.f.prRoot, ".git")), true, ".git vuelve aunque no se lanzó el SDK"); assert.equal(await exists(hiddenGit(during.f.prRoot)), false);
	for (const mark of [undefined, "", "abc", "-5", "1.5", "0", "1e9"]) {
		const invalid = await stage(() => START, mark === undefined ? {} : { REVIEW_STARTED_AT: mark });
		assert.deepEqual([invalid.ok, invalid.runs.length, invalid.lines], [false, 0, ["Reviewer sin resultado: sdk_error"]], String(mark));
		assert.equal((await saved(invalid.f, "result.json")).reason, "sdk_error"); assert.equal(await exists(join(invalid.f.prRoot, ".git")), true);
	}
	const future = await stage(() => START, { REVIEW_STARTED_AT: String(START / 1000 + 3600) });
	assert.equal(future.ok, true); assert.equal(future.runs[0]!.remainingMs, REVIEW_BUDGET_MS); assert.deepEqual(future.signals, [REVIEW_BUDGET_MS]);
});

test("review: si el reviewer no termina deja UNA línea con el motivo y los números, guarda el resultado y devuelve .git; una excepción no filtra su texto", async (t) => {
	const f = await stageFixture(t), env = { REVIEW_STARTED_AT: MARK }, input = { directory: f.directory, prRoot: f.prRoot, env };
	const exhausted: ReadonlyReviewResult = { ...reviewFailure("max_turns"), turns: 81, durationSeconds: 612 };
	const a = stageDeps({ run: async () => exhausted });
	assert.equal(await reviewStage(input, a.deps), false);
	assert.deepEqual(a.lines, ["Reviewer sin resultado: max_turns (80 de 80 turnos, 612 s)"]);
	assert.deepEqual(await saved(f, "result.json"), JSON.parse(JSON.stringify(exhausted))); assert.equal(await exists(join(f.prRoot, ".git")), true);
	const b = stageDeps({ run: async () => { throw new Error("SENTINEL-secreto"); } });
	assert.equal(await reviewStage(input, b.deps), false);
	assert.deepEqual(b.lines, ["Reviewer sin resultado: sdk_error"]); assert.equal(await exists(join(f.prRoot, ".git")), false, "un runner que tira no confirma que el SDK se detuvo: .git queda apartado");
	await restoreGit(f.prRoot); assert.equal(await exists(join(f.prRoot, ".git")), true, "y finish lo devuelve");
	// Antes de guardar un resultado: una sola línea sdk_error y nada guardado. Tampoco se lanza el SDK.
	const g = await stageFixture(t); await rm(join(g.directory, "metadata.json"));
	const c = stageDeps(); assert.equal(await reviewStage({ directory: g.directory, prRoot: g.prRoot, env }, c.deps), false);
	assert.deepEqual([c.lines, c.runs.length, await exists(join(g.directory, "result.json"))], [["Reviewer sin resultado: sdk_error"], 0, false]);
	const h = await stageFixture(t); await writeFile(join(h.directory, "prompt.json"), "otro material");
	const d = stageDeps(); assert.equal(await reviewStage({ directory: h.directory, prRoot: h.prRoot, env }, d.deps), false);
	assert.deepEqual([d.lines, d.runs.length], [["Reviewer sin resultado: sdk_error"], 0]);
});

test("review: después de un aborto espera, con tope, a que el proceso del SDK termine antes de devolver .git; si no lo confirma, .git queda apartado y lo devuelve finish", async (t) => {
	/** Un review que se aborta a los 15 ms de lanzar el SDK, cuyo `return()` hace `returning` y al que el runner le espera `exitWaitMs`. */
	const aborted = async (f: Fixture, query: ReadonlyReviewQuery, exitWaitMs: number) => {
		const controller = new AbortController();
		const stage = stageDeps({ signal: () => controller.signal, run: (input) => { setTimeout(() => controller.abort(), 15); return runReadonlyGhaReview({ ...input, exitWaitMs, query }); } });
		return { ok: await reviewStage({ directory: f.directory, prRoot: f.prRoot, env: { REVIEW_STARTED_AT: MARK } }, stage.deps), lines: stage.lines };
	};
	const events = [said("m1", reads("Read"))];
	// El proceso termina con demora pero dentro del tope: .git sigue apartado hasta entonces y vuelve después.
	const slow = await stageFixture(t); let atExit: { git: boolean; hidden: boolean } | undefined;
	const first = await aborted(slow, () => sdkStream(events, "hang", [], async () => { await delay(60); atExit = { git: await exists(join(slow.prRoot, ".git")), hidden: await exists(hiddenGit(slow.prRoot)) }; }), 2000);
	assert.equal(first.ok, false); assert.match(first.lines[0]!, /^Reviewer sin resultado: aborted \(1 de 80 turnos, \d+ s\)$/);
	assert.deepEqual(atExit, { git: false, hidden: true }, ".git sigue apartado hasta que el proceso terminó");
	assert.equal(await exists(join(slow.prRoot, ".git")), true, "y vuelve cuando lo confirmó"); assert.equal(await exists(hiddenGit(slow.prRoot)), false);
	assert.equal((await saved(slow, "result.json")).sdkStopped, true);
	// El proceso no termina dentro del tope (o el SDK no ofrece cómo esperarlo): no se confirma, .git sigue apartado y lo devuelve `finish`.
	const noReturn: ReadonlyReviewQuery = () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }), close: () => {} });
	for (const [name, query] of [["return que no termina", () => sdkStream(events, "hang", [], () => new Promise(() => {}))], ["sin return", noReturn], ["return que falla", () => sdkStream(events, "hang", [], async () => { throw new Error("SENTINEL-return"); })]] as const) {
		const stuck = await stageFixture(t), second = await aborted(stuck, query, 25);
		assert.equal(second.ok, false, name); assert.equal(second.lines.length, 1, name); assert.match(second.lines[0]!, /^Reviewer sin resultado: aborted/, name);
		assert.equal(await exists(join(stuck.prRoot, ".git")), false, `${name}: sin confirmar, .git sigue apartado`); assert.equal(await exists(hiddenGit(stuck.prRoot)), true, name);
		const result = await saved(stuck, "result.json"); assert.deepEqual([result.reason, result.sdkStopped], ["aborted", false], name);
		const { deps } = finishDeps(stuck), receipt = await finish(stuck, deps);
		assert.deepEqual([receipt.state, receipt.reason], ["error", "aborted"], name); assert.equal(await exists(join(stuck.prRoot, ".git")), true, `${name}: finish lo devuelve`); assert.equal(await exists(hiddenGit(stuck.prRoot)), false, name);
	}
});

test("review: el saneamiento del checkout se interrumpe cuando vence el plazo: aborted, sin apartar .git ni lanzar el SDK; una falla que no es del plazo no guarda resultado", async (t) => {
	const f = await stageFixture(t), env = { REVIEW_STARTED_AT: MARK };
	const cut = stageDeps({ signal: () => AbortSignal.abort() });
	assert.equal(await reviewStage({ directory: f.directory, prRoot: f.prRoot, env }, cut.deps), false);
	assert.deepEqual([cut.lines, cut.runs.length], [["Reviewer sin resultado: aborted"], 0]);
	assert.equal((await saved(f, "result.json")).reason, "aborted"); assert.equal(await exists(join(f.prRoot, ".git")), true); assert.equal(await exists(hiddenGit(f.prRoot)), false, "no llegó a apartar .git");
	// Sin ser del plazo (el checkout no existe), no es un aborto: una sola línea sdk_error y nada guardado.
	const g = await stageFixture(t), broken = stageDeps();
	assert.equal(await reviewStage({ directory: g.directory, prRoot: join(g.root, "no-existe"), env }, broken.deps), false);
	assert.deepEqual([broken.lines, broken.runs.length, await exists(join(g.directory, "result.json"))], [["Reviewer sin resultado: sdk_error"], 0, false]);
});

test("sanitizeCheckout se interrumpe con la señal: mira en cada entrada, tira su motivo y no sigue recorriendo", async (t) => {
	const { checkout } = await checkoutFixture(t), exists = (path: string) => lstat(join(checkout, path)).then(() => true, () => false);
	await assert.rejects(sanitizeCheckout(checkout, AbortSignal.abort()), { name: "AbortError" });
	for (const kept of [".env", "config/id_rsa", "link-out.txt"]) assert.equal(await exists(kept), true, `${kept}: con la señal ya vencida no se toca nada`);
	let checks = 0;
	const signal = { throwIfAborted() { if (++checks > 2) throw Object.assign(new Error("plazo"), { name: "AbortError" }); } } as AbortSignal;
	await assert.rejects(sanitizeCheckout(checkout, signal), { name: "AbortError" }); assert.equal(checks, 3, "se corta en la primera entrada que ve el corte");
	assert.equal(await sanitizeCheckout(checkout, new AbortController().signal) > 0, true, "sin corte recorre todo");
	for (const gone of [".env", "config/id_rsa", "link-out.txt"]) assert.equal(await exists(gone), false, gone);
});

test("finish: el recibo lleva el motivo y los conteos de review, y distingue resultado faltante, material incompleto y revalidación fallida", async (t) => {
	const pass = JSON.stringify({ verdict: "pass", findings: [] });
	const ran = (over: Record<string, unknown> = {}) => ({ conclusion: "success", structuredOutput: pass, toolsObserved: 0, usage: null, turns: 41, maxTurns: 80, durationSeconds: 300, ...over });
	const receiptOf = async (result: unknown, over: Partial<FinishStageDeps> = {}, complete = true) => {
		const f = await stageFixture(t, complete);
		if (result !== undefined) await writeFile(join(f.directory, "result.json"), typeof result === "string" ? result : JSON.stringify(result));
		const { deps, lines } = finishDeps(f, over), receipt = await finish(f, deps);
		assert.equal(Value.Check(GhaReviewArtifactSchema, receipt), true);
		assert.deepEqual(await saved(f, "review.json"), JSON.parse(JSON.stringify(receipt)), "lo que se escribe es el recibo");
		return { receipt, lines };
	};
	// Terminó bien: los conteos sí, el motivo no, y nada que decir en el log.
	const done = await receiptOf(ran({ note: "SENTINEL-texto" }));
	assert.deepEqual([done.receipt.state, done.receipt.verdict, done.receipt.turns, done.receipt.maxTurns, done.receipt.durationSeconds], ["complete", "pass", 41, 80, 300]);
	assert.ok(!("reason" in done.receipt)); assert.deepEqual(done.lines, []); assert.ok(!JSON.stringify(done.receipt).includes("SENTINEL"));
	const withFindings = await receiptOf(ran({ structuredOutput: JSON.stringify({ verdict: "findings", findings: [finding()] }) }));
	assert.deepEqual([withFindings.receipt.state, withFindings.receipt.verdict, withFindings.receipt.findings.length], ["complete", "findings", 1]);
	// No terminó: el motivo del runner, con sus conteos, en el recibo y en una línea.
	const exhausted = await receiptOf(ran({ conclusion: "failure", structuredOutput: "", reason: "max_turns", turns: 81 }));
	assert.deepEqual([exhausted.receipt.state, exhausted.receipt.reason, exhausted.receipt.turns, exhausted.receipt.maxTurns], ["error", "max_turns", 81, 80]);
	assert.deepEqual(exhausted.lines, ["Recibo sin acreditar: max_turns (80 de 80 turnos, 300 s)"]);
	// Un resultado ausente, ilegible o inválido: sdk_error, sin inventar turnos.
	for (const result of [undefined, "{broken", "[]", {}, ran({ conclusion: "failure", reason: "texto libre" }), ran({ turns: -1 }), ran({ maxTurns: 0 }), ran({ conclusion: "otro" })]) {
		const missing = await receiptOf(result);
		assert.deepEqual([missing.receipt.state, missing.receipt.reason, "turns" in missing.receipt, missing.lines], ["error", "sdk_error", false, ["Recibo sin acreditar: sdk_error"]], JSON.stringify(result));
	}
	// Un fallo sin motivo (no debería pasar) también dice sdk_error.
	assert.equal((await receiptOf(ran({ conclusion: "failure", structuredOutput: "" }))).receipt.reason, "sdk_error");
	// El material incompleto no corrió al reviewer: incomplete, sin motivo del SDK ni conteos, y sin línea.
	const incomplete = await receiptOf(undefined, {}, false);
	assert.deepEqual([incomplete.receipt.state, "reason" in incomplete.receipt, "turns" in incomplete.receipt, incomplete.lines], ["incomplete", false, false, []]);
	// El reviewer terminó bien pero el PR ya no es el mismo: revalidation, sin su salida y con sus conteos; no es una falla del SDK.
	const moved = pullOf({ head: { sha: "c".repeat(40), ref: "work", repo: { full_name: repo } } });
	const found = ran({ structuredOutput: JSON.stringify({ verdict: "findings", findings: [finding()] }) });
	for (const over of [{ readPull: async () => moved }, { readPull: async () => { throw new Error("SENTINEL-gh"); } }, { readPull: async () => pullOf({ merged: true }) }, { git: async () => "f".repeat(40) }] as Partial<FinishStageDeps>[]) {
		const stale = await receiptOf(found, over);
		assert.deepEqual([stale.receipt.state, stale.receipt.reason, stale.receipt.verdict, stale.receipt.findings, stale.receipt.turns], ["error", "revalidation", "unknown", [], 41]);
		assert.deepEqual(stale.lines, ["Recibo sin acreditar: revalidation (41 de 80 turnos, 300 s)"]);
	}
	// Si ya había una falla del runner, manda esa.
	assert.equal((await receiptOf(ran({ conclusion: "failure", structuredOutput: "", reason: "aborted" }), { readPull: async () => moved })).receipt.reason, "aborted");
	// Terminó bien pero el host no acepta lo que dijo.
	const unknown = await receiptOf(ran({ structuredOutput: JSON.stringify({ verdict: "unknown", findings: [] }) }));
	assert.deepEqual([unknown.receipt.state, unknown.receipt.reason, unknown.lines], ["incomplete", "unknown_verdict", ["Recibo sin acreditar: unknown_verdict (41 de 80 turnos, 300 s)"]]);
	for (const output of ["", JSON.stringify({ verdict: "findings", findings: [] }), JSON.stringify({ verdict: "pass", findings: [finding(), { ...finding(), message: "Otro con el mismo id" }] })]) assert.equal((await receiptOf(ran({ structuredOutput: output }))).receipt.reason, "schema", output);
	// Si `review` murió con .git apartado, finish lo devuelve antes de revalidar.
	const f = await stageFixture(t); await hideGit(f.prRoot);
	const { deps } = finishDeps(f); assert.equal((await finish(f, deps)).state, "error"); assert.equal(await exists(join(f.prRoot, ".git")), true); assert.equal(await exists(hiddenGit(f.prRoot)), false);
});

test("review + finish con el runner de verdad: un SDK colgado se corta por plazo y deja motivo y turnos, y finish escribe el recibo aunque la señal de review ya venció", async (t) => {
	const f = await stageFixture(t), log: string[] = [], events = [said("m1", reads("Read")), said("m1", { type: "text" }), said("m2")];
	const stage = stageDeps({ signal: () => { const cut = new AbortController(); setTimeout(() => cut.abort(new DOMException("plazo", "TimeoutError")), 15); return cut.signal; }, run: (input) => runReadonlyGhaReview({ ...input, query: () => sdkStream(events, "hang", log), exitWaitMs: 10 }) });
	assert.equal(await reviewStage({ directory: f.directory, prRoot: f.prRoot, env: { REVIEW_STARTED_AT: MARK } }, stage.deps), false);
	assert.equal(stage.lines.length, 1); assert.match(stage.lines[0]!, /^Reviewer sin resultado: aborted \(2 de 80 turnos, \d+ s\)$/);
	assert.deepEqual(log, ["close", "return"]); assert.equal(await exists(join(f.prRoot, ".git")), true);
	const { deps, lines } = finishDeps(f), receipt = await finish(f, deps);
	assert.deepEqual([receipt.state, receipt.reason, receipt.turns, receipt.maxTurns], ["error", "aborted", 2, 80]);
	assert.equal(lines.length, 1); assert.match(lines[0]!, /^Recibo sin acreditar: aborted \(2 de 80 turnos, \d+ s\)$/);
});

test("workflow: la marca de inicio se registra en el primer paso, antes de los checkouts; el job conserva sus 20 minutos y finish y la subida de review.json corren tras un review fallido", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	const job = workflow.slice(workflow.indexOf("\n  review_contract:")), steps = job.slice(job.indexOf("\n    steps:"));
	const first = steps.split("\n").find((line) => /^ {6}- /.test(line))!;
	assert.match(first, /marca de inicio/); assert.ok(steps.indexOf("REVIEW_STARTED_AT=$(date -u +%s)") < steps.indexOf("actions/checkout@v4"), "la marca va antes de los checkouts");
	assert.match(job, /\n    timeout-minutes: 20\n/); assert.ok(!/\n {4}env:[^]*?REVIEW_STARTED_AT/.test(job.slice(0, job.indexOf("\n    steps:"))), "la marca la deja el runner, no el PR ni un input");
	assert.match(job, /name: Reviewer aislado[^\n]*\n\s+if: steps\.prepare\.outputs\.complete == 'true'/);
	assert.match(job, /name: Finalizar recibo[^\n]*\n\s+if: always\(\) && steps\.prepare\.outcome == 'success'/);
	assert.match(job, /actions\/upload-artifact@v4\n\s+if: always\(\) && steps\.prepare\.outcome == 'success'/);
	assert.match(job, /path: \$\{\{ runner\.temp \}\}\/omi-review-v1\/review\.json\n/); assert.ok(!job.includes("result.json"), "el artefacto sube sólo review.json");
});
