import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { INSTALL_SCRIPT, fakeRelease, installerEnv, runInstaller } from "./helpers/installer.ts";
import { tempDir } from "./helpers/io.ts";

const read = (path: string): Promise<string> => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("install.sh_instala binario y runtime en ~/.omi", async (t) => {
	const home = await tempDir(t);
	const result = runInstaller(await fakeRelease(t), home);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(execFileSync(join(home, ".omi/bin/omi"), ["--version"], { encoding: "utf8" }), "1.0.0\n");
	assert.equal((await stat(join(home, ".omi/runtime/theme/dark.json"))).isFile(), true);
	assert.equal((await stat(join(home, ".omi/runtime/omi"))).isFile(), true);
});

test("install.sh usa gh autenticado para los assets de un repo privado", async (t) => {
	const home = await tempDir(t);
	const release = await fakeRelease(t);
	const tools = await tempDir(t);
	await writeFile(join(tools, "curl"), "#!/bin/sh\necho descarga-sin-autenticar >&2\nexit 99\n", { mode: 0o755 });
	await writeFile(join(tools, "gh"), `#!/bin/sh
if [ "$1" = auth ]; then exit 0; fi
if [ "$1" = release ] && [ "$2" = download ]; then
  shift 2
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --pattern) asset=$2; shift 2 ;;
      --dir) dest=$2; shift 2 ;;
      *) shift ;;
    esac
  done
  cp "$FAKE_RELEASE/$asset" "$dest/$asset"
  exit $?
fi
exit 1
`, { mode: 0o755 });
	const env = installerEnv(home, release, { PATH: `${tools}:${process.env.PATH}`, FAKE_RELEASE: release });
	delete env.OMI_INSTALL_BASE;
	const result = spawnSync("sh", [INSTALL_SCRIPT], { encoding: "utf8", env });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(execFileSync(join(home, ".omi/bin/omi"), ["--version"], { encoding: "utf8" }), "1.0.0\n");
});

test("install.sh_cae al bundle si el binario suelto no arranca", async (t) => {
	const home = await tempDir(t);
	const result = runInstaller(await fakeRelease(t, { binary: "#!/bin/sh\nexit 137\n" }), home);
	assert.equal(result.status, 0, result.stderr);
	assert.match(await readFile(join(home, ".omi/bin/omi"), "utf8"), /exec .*runtime\/omi/);
	assert.equal(execFileSync(join(home, ".omi/bin/omi"), ["--version"], { encoding: "utf8" }), "1.0.0\n");
});

test("install.sh fallback no interpreta caracteres de shell del HOME", async (t) => {
	const home = join(await tempDir(t), "home $unknown ' \" \\ `false`");
	const result = runInstaller(await fakeRelease(t, { binary: "#!/bin/sh\nexit 137\n" }), home);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(execFileSync(join(home, ".omi/bin/omi"), ["--version"], { encoding: "utf8" }), "1.0.0\n");
});

test("install.sh_falla con un mensaje claro si nada arranca", async (t) => {
	const home = await tempDir(t);
	const broken = "#!/bin/sh\nexit 137\n";
	const result = runInstaller(await fakeRelease(t, { binary: broken, bundled: broken }), home);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /no arranca/);
});

test("install.sh_no instala nada si el checksum no coincide", async (t) => {
	const home = await tempDir(t);
	const result = runInstaller(await fakeRelease(t, { tamper: true }), home);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /SHA-256/);
	await assert.rejects(stat(join(home, ".omi/bin/omi")));
});

test("ci.yml_instala zsh y fish y exige que los tests del instalador abran sus shells nuevos", async () => {
	const workflow = await read(".github/workflows/ci.yml");
	const install = /apt-get[^\n]* install [^\n]*/.exec(workflow)?.[0] ?? "";
	for (const shell of ["zsh", "fish"]) assert.match(install, new RegExp(`\\s${shell}(\\s|$)`), shell);
	assert.match(workflow, /OMI_REQUIRE_SHELLS: "1"/);
	// release.yml corre npm test sin zsh ni fish: ahí faltar un shell se deja dicho, no falla.
	assert.doesNotMatch(await read(".github/workflows/release.yml"), /OMI_REQUIRE_SHELLS/);
});

// Un solo runner de 4 vCPU tardaba ~10 min en npm test: se reparte en shards y «cierre» los junta.
test("ci.yml_los shards corren los mismos tests que npm test y «cierre» sólo es verde si todo pasó", async () => {
	const workflow = await read(".github/workflows/ci.yml");
	const npmTest = (JSON.parse(await read("package.json")) as { scripts: Record<string, string> }).scripts.test!;
	const shards = /shard: \[([\d, ]+)\]/.exec(workflow)?.[1]?.split(", ").map(Number) ?? [];
	assert.deepEqual(shards, Array.from({ length: shards.length }, (_, i) => i + 1));
	assert.ok(shards.length > 1);
	const command = new RegExp(`run: node --test --test-shard=\\$\\{\\{ matrix\\.shard \\}\\}/${shards.length} (.+)`).exec(workflow)?.[1];
	assert.equal(`node --test ${command}`, npmTest, "mismos flags y patrón que npm test");
	const tests = workflow.slice(workflow.indexOf("\n  tests:"), workflow.indexOf("\n  packaging:"));
	assert.match(tests, /setup-bun/, "packaging.test.ts arma el bundle con bun");
	const packaging = workflow.slice(workflow.indexOf("\n  packaging:"), workflow.indexOf("\n  cierre:"));
	for (const step of ["run: npm run typecheck", "run: npm run test:packaging", "setup-bun"]) assert.ok(packaging.includes(step), step);
	const cierre = workflow.slice(workflow.indexOf("\n  cierre:"));
	assert.match(cierre, /needs: \[tests, packaging\]/);
	assert.match(cierre, /if: always\(\)/);
	assert.match(cierre, /\[ "\$TESTS" = success \] && \[ "\$PACKAGING" = success \]/);
});

test("bump-pi.yml_es programado y sólo abre el PR después de los tests", async () => {
	const workflow = await read(".github/workflows/bump-pi.yml");
	assert.match(workflow, /schedule:/);
	assert.match(workflow, /@earendil-works\/pi-coding-agent/);
	const test = workflow.indexOf("run: npm test");
	assert.ok(test > 0 && test < workflow.indexOf("gh pr create"));
	assert.match(workflow, /--save-exact/);
	assert.match(workflow, /setup-bun/);
	const packaging = workflow.indexOf("run: npm run test:packaging");
	assert.ok(packaging > 0 && packaging < workflow.indexOf("gh pr create"));
	assert.doesNotMatch(workflow, /gh pr merge/);
	assert.match(workflow, /git ls-remote.*--heads/);
});

test("bump-pi.yml_publica el check que exige main sólo después de sus gates", async () => {
	const workflow = await read(".github/workflows/bump-pi.yml");
	assert.match(workflow, /checks: write/);
	assert.doesNotMatch(workflow, /gh workflow run/);
	const check = workflow.indexOf("/check-runs");
	assert.ok(check > workflow.indexOf("run: npm run test:packaging"));
	assert.ok(check > workflow.indexOf('git push origin "$branch"'));
	assert.match(workflow, /-f name=cierre/);
	assert.match(workflow, /-f head_sha="\$\(git rev-parse HEAD\)"/);
	assert.match(workflow, /-f conclusion=success/);
});

test("bump-pi.yml_recrea una rama sin PR y respeta la que ya tuvo uno", async () => {
	const workflow = await read(".github/workflows/bump-pi.yml");
	const lookup = workflow.indexOf('gh pr list --head "$branch" --state all');
	const remove = workflow.indexOf('git push origin --delete "$branch"');
	assert.ok(lookup > 0 && lookup < remove);
	assert.ok(remove < workflow.indexOf('git push origin "$branch"'));
});

test("release.yml_publica desde main sólo después de todos los gates", async () => {
	const workflow = await read(".github/workflows/release.yml");
	assert.match(workflow, /branches: \[main\]/);
	assert.doesNotMatch(workflow, /tags:/);
	assert.match(workflow, /setup-bun/);
	assert.match(workflow, /scripts\/next-release\.ts/);
	const publish = workflow.indexOf("gh release create");
	const steps = ["npm version", "npm run typecheck", "npm test", "npm run test:packaging", "scripts/build-release.ts"];
	let previous = workflow.indexOf("\n  build:");
	assert.ok(previous > 0);
	for (const step of steps) {
		const at = workflow.indexOf(step, previous);
		assert.ok(at > previous && at < publish, step);
		previous = at;
	}
});

test("release.yml_arranca en cada plataforma lo mismo que publica", async () => {
	const { PLATFORMS } = await import("../src/upgrade/release.ts");
	const workflow = await read(".github/workflows/release.yml");
	const runners = /runner: \[(.+)\]/.exec(workflow)?.[1]?.split(", ") ?? [];
	assert.equal(runners.length, PLATFORMS.length);
	assert.deepEqual(runners.sort(), ["macos-15-intel", "macos-latest", "ubuntu-24.04-arm", "ubuntu-latest"]);
	assert.match(workflow, /fail-fast: false/);
	assert.match(workflow, /needs: \[plan, build\]/);
	assert.match(workflow, /needs: \[plan, macos, boot\]/);

	const boot = workflow.slice(workflow.indexOf("\n  boot:"), workflow.indexOf("\n  release:"));
	assert.match(boot, /download-artifact/);
	assert.match(boot, /OMI_INSTALL_BASE=/);
	assert.match(boot, /cayó al bundle/);
	assert.match(boot, /--mode rpc/);
	// Una instalación nueva viene sin skills, y cero skills no puede pasar si omi no contestó.
	assert.match(boot, /\[ ! -e "\$HOME\/\.omi\/runtime\/skills" \]/);
	assert.match(boot, /jq -se '.*\.success == true.*length == 1.*\.source != "skill"/);
	// fd y rg del runtime corren en cada plataforma: en macOS Intel llegan sin firma.
	for (const name of ["fd", "rg"]) assert.match(boot, new RegExp(`"\\$HOME/\\.omi/runtime/bin/${name}" --version`), name);

	const release = workflow.slice(workflow.indexOf("\n  release:"));
	assert.doesNotMatch(release, /build-release|npm ci/);
	assert.match(release, /download-artifact/);
	assert.ok(release.indexOf("sha256sum -c checksums.txt") < release.indexOf("gh release create"));
});

test("release.yml_prueba macOS antes de publicar, a la par del build", async () => {
	const workflow = await read(".github/workflows/release.yml");
	assert.match(workflow, /runs-on: macos-latest/);
	assert.match(workflow, /\n {2}release:\n {4}needs: \[plan, macos, boot\]\n/);
	assert.match(workflow, /\n {2}build:\n {4}needs: plan\n/, "build no espera a macos");
});

// Repetir npm test en el release llevaba ~7 min por versión sobre un árbol que el PR ya había probado.
test("release.yml_no repite los tests de un árbol que ya pasó «cierre» en su PR; si no, corren", async () => {
	const workflow = await read(".github/workflows/release.yml");
	const build = workflow.slice(workflow.indexOf("\n  build:"), workflow.indexOf("\n  boot:"));
	const check = build.slice(build.indexOf("id: ci"), build.indexOf("uses: actions/setup-node"));
	assert.ok(check.length > 0, "falta el paso que mira el CI");
	assert.match(check, /"\$EVENT" = push/, "un dispatch corre todo");
	assert.match(check, /\$GITHUB_SHA\^\{tree\}/);
	assert.match(check, /commits\/\$GITHUB_SHA\/pulls/);
	assert.match(check, /\.commit\.tree\.sha[^"]*\)" = "\$tree"/, "el mismo árbol, no sólo el mismo PR");
	assert.match(check, /\|\| heads=""/, "una lectura que falla corre los tests, no corta el release");
	assert.match(check, /\|\| passed=0/);
	assert.match(check, /check_name=cierre/);
	assert.match(check, /\.app\.slug == "github-actions" and \.conclusion == "success"/);
	assert.match(build, /checks: read/); assert.doesNotMatch(build, /: write/);
	for (const step of ["run: npm run typecheck", "run: npm test", "run: npm run test:packaging"]) {
		const at = build.indexOf(step);
		assert.ok(at > 0, step);
		assert.match(build.slice(build.lastIndexOf("\n      - ", at), at), /if: steps\.ci\.outputs\.tested != 'true'/, step);
	}
	assert.doesNotMatch(build.slice(build.lastIndexOf("\n      - ", build.indexOf("scripts/build-release.ts")), build.indexOf("scripts/build-release.ts")), /if:/, "el build siempre corre");
});

test("release.yml_no empuja a main, fija el commit y no cancela una publicación", async () => {
	const workflow = await read(".github/workflows/release.yml");
	assert.doesNotMatch(workflow, /git push/);
	assert.match(workflow, /--target "\$GITHUB_SHA"/);
	assert.match(workflow, /cancel-in-progress: false/);
});

test("release.yml_el dry-run y otras ramas no publican", async () => {
	const workflow = await read(".github/workflows/release.yml");
	assert.match(workflow, /if: github\.ref == 'refs\/heads\/main' && inputs\.dry_run != true/);
	assert.match(workflow, /dry_run:\n\s+description: .+\n\s+type: boolean\n\s+default: true/);
});

test("buildRelease no borra archivos previos del directorio de salida", async (t) => {
	const { buildRelease } = await import("../scripts/build-release.ts");
	const out = await tempDir(t);
	await writeFile(join(out, "keep.txt"), "user data\n");
	await buildRelease([], out);
	assert.equal(await readFile(join(out, "keep.txt"), "utf8"), "user data\n");
});

test("buildRelease rechaza un checkout Git como salida sin tocarlo", async (t) => {
	const { buildRelease } = await import("../scripts/build-release.ts");
	const out = await tempDir(t);
	await mkdir(join(out, ".git"));
	await writeFile(join(out, "keep.txt"), "user data\n");
	await assert.rejects(buildRelease([], out), /unsafe_release_output/);
	assert.equal(await readFile(join(out, "keep.txt"), "utf8"), "user data\n");
});

test("build-release_declara las cuatro plataformas", async () => {
	const { PLATFORMS } = await import("../src/upgrade/release.ts");
	assert.deepEqual([...PLATFORMS], ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"]);
	assert.match(await read("scripts/build-release.ts"), /bun-\$\{platform\}/);
});
