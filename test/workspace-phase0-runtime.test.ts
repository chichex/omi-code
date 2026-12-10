import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers/io.ts";
import { plainTerminal } from "./helpers/workspace-pty.ts";
import { ptyReport, runPty } from "./helpers/pty-driver.ts";

// #133 (Fase 0 de OMI Flow): el detalle de un issue no clasifica, no crea worktree ni arranca nada; desde la Fase 1 se
// abre con d, y Enter equivale a /omi-flow #N. Acá el repo no tiene issues habilitados en GitHub: el flujo lo dice y no
// crea nada. Cada paso espera lo que la TUI pintó desde su tecla. Ctrl+2 (\x1b[50;5u) abre Issues; Ctrl+5 (\x1b[53;5u), OMI.
const script = String.raw`
def run():
    wait('chat', lambda: painted('Enter enviar'))
    m = mark(); send(b'\x1b[50;5u')
    wait('issues', lambda: painted('ISSUE_RUNTIME_TRIAGE', m))
    m = mark(); send(b'd')
    wait('detalle', lambda: opened('sólo lectura', m))
    if painted('iniciar trabajo', m) or painted('retomar trabajo', m): fail('el detalle ofrece arrancar un trabajo')
    m = mark(); send(b'\r')
    wait('detalle cerrado', lambda: closed(m))
    m = mark(); send(b'\r')
    wait('flujo', lambda: painted('no tiene issues habilitados', m))
    # Sin el harness no hay Progreso: Ctrl+6 no abre nada.
    m = mark(); send(b'\x1b[54;5u'); hold(0.5)
    if painted('Recorrido del harness', m) or painted('PROGRESO', m): fail('Ctrl+6 abrió Progreso')
    m = mark(); send(b'\x1b[53;5u')
    wait('omi', lambda: painted('p perfiles', m))
    m = mark(); send(b'p')
    wait('perfiles', lambda: painted('PERFILES DE MODELOS', m) and painted('Orquestador', m))
    m = mark(); send(b'\x1b')
    wait('omi otra vez', lambda: painted('PROYECTO OMI', m))
    hold(0.5)
    leave('salida')
`;

test("workspace_fase0 real: d en Issues muestra el detalle, Enter corre /omi-flow #N, Ctrl+6 no abre nada y OMI › p abre Perfiles", { skip: process.platform === "win32", timeout: 180_000 }, async (t) => {
	const home = await tempDir(t); const root = join(home, "repo"); const agent = join(home, ".omi/agent"); const bin = join(home, "bin");
	for (const path of [root, agent, bin]) await mkdir(path, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-b", "main"); git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
	git("remote", "add", "origin", "https://github.com/test/repo.git");
	await writeFile(join(root, "main.txt"), "MAIN_ONLY\n"); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-m", "main");
	const main = git("rev-parse", "main"); await writeFile(join(root, "local.txt"), "LOCAL_UNCOMMITTED\n");
	await writeFile(join(bin, "gh"), `#!${process.execPath}\nconst args = process.argv.slice(2); console.log(JSON.stringify(args[0] === 'issue' ? args[1] === 'list' ? [{number:42,title:'ISSUE_RUNTIME_TRIAGE',url:'https://github.com/test/repo/issues/42',labels:[{name:'bug'}],author:{login:'ada'}}] : {number:42,title:'ISSUE_RUNTIME_TRIAGE',url:'https://github.com/test/repo/issues/42',labels:[{name:'bug'}],body:'Fix the broken filter'} : args[0] === 'run' ? [] : args[0] === 'repo' ? {nameWithOwner:'test/repo',hasIssuesEnabled:false,isFork:false,defaultBranchRef:{name:'main'}} : {currentBranch:null}));\n`, { mode: 0o755 });
	// Ningún paso de este recorrido le habla al modelo: hablarle es un POST a /v1/chat/completions, como en workspace-main-runtime y en los tests de
	// runtime de flow. Cualquier otro pedido al servidor se responde 404 y se guarda aparte (método y ruta) para mostrarlo si el test falla.
	const requests: string[] = [], ignored: string[] = [];
	const server = createServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") { ignored.push(`${request.method} ${request.url}`); request.resume(); response.writeHead(404); response.end(); return; }
		let body = ""; request.on("data", (data: Buffer) => { body += data; });
		request.on("end", () => { requests.push(body); response.writeHead(500); response.end(); });
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
	await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { mock: { baseUrl, api: "openai-completions", apiKey: "test-not-a-key", models: [{ id: "triage", name: "Test triage", contextWindow: 200000, maxTokens: 8192 }] } } }));
	const binary = fileURLToPath(new URL("../bin/omi.ts", import.meta.url));
	const result = await runPty(script, process.execPath, [binary, "--provider", "mock", "--model", "triage", "--no-extensions", "--no-context-files", "--no-skills", "--approve"], {
		cwd: root, totalSeconds: 120, env: { ...process.env, HOME: home, OMI_HOME: "", PATH: bin + delimiter + process.env.PATH },
	});
	const plain = plainTerminal(result.output);
	assert.equal(result.result, "fin", ptyReport(result)); assert.equal(result.phase, "salida", ptyReport(result)); assert.equal(result.code, 0, ptyReport(result));
	assert.deepEqual(requests, [], `no se clasificó ni se arrancó nada (pedidos ignorados, que no son de chat: ${ignored.length ? ignored.join(", ") : "ninguno"})`);
	await assert.rejects(access(join(home, "repo-worktrees")), "no se creó un worktree");
	await assert.rejects(access(join(root, ".git/omi/issue-workspaces")), "no se guardó una preparación");
	assert.equal(git("branch", "--list"), "* main"); assert.equal(git("rev-parse", "main"), main);
	assert.equal(await readFile(join(root, "local.txt"), "utf8"), "LOCAL_UNCOMMITTED\n");
	for (const gone of [/iniciar trabajo|Empezar el trabajo|Clasificando/, /Listo para retomar|Sin triage/, /FOUNDATIONS|FALTA CONFIGURAR/, /Extension error|TypeError|exceeds terminal width|Stale extension/]) assert.doesNotMatch(plain, gone);
});
