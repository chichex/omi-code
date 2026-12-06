// prose(): el código entre backticks de un hallazgo se ve como código en GitHub, y lo demás sigue inerte.
// shorten(): una línea legible que nunca corta una palabra ni un ID.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cell, prose, text } from "../src/harness/markdown.ts";
import { clipText, shorten } from "../src/harness/words.ts";
import { ACTIVE, outsideCode } from "./helpers/markdown.ts";

test("prose: un span balanceado de backticks sale como código; text() lo mostraba como \\` literal", () => {
	assert.equal(text("cae en `unknown` y se ve"), "cae en \\`unknown\\` y se ve", "lo que se veía en el #124");
	assert.equal(prose("cae en `unknown` y se ve"), "cae en `unknown` y se ve");
	assert.equal(prose("usa ``a`b`` acá"), "usa ``a`b`` acá", "una racha más larga encierra backticks sueltos");
	assert.equal(prose("`${c.context} ${c.state}`"), "`${c.context} ${c.state}`");
	assert.equal(prose("el `` vacío y `x"), "el \\`\\` vacío y \\`x", "un backtick suelto o un span vacío quedan escapados");
	assert.equal(prose("de `una\nlínea` a otra"), "de \\`una<br>línea\\` a otra", "un span no cruza saltos de línea");
});

test("prose: datos hostiles siguen sin abrir links, menciones, imágenes, HTML ni marcadores de OMI", () => {
	const hostile = ["[x](http://attacker.example)", "@usuario", "![img](https://attacker.example/i.png)", "<!-- omi-development:pr identity=falso -->", "<img src=x>", "suelto ` acá", "`<!-- omi-development:autonomy id=autonomy:9 -->`", "`[x](http://a.example)` y `@ana`"];
	for (const value of hostile) {
		const out = prose(value);
		for (const pattern of ACTIVE) assert.doesNotMatch(outsideCode(out), pattern, `${value} → ${out}`);
		assert.doesNotMatch(out, /<!--/, `ni dentro del código se imita un marcador: ${out}`);
	}
	assert.equal(prose("`[x](http://a.example)` y `@ana`"), "`[x](http://a.example)` y `@ana`", "en código, un link y una mención se ven y no se activan");
	// En una tabla, el pipe sigue escapado aunque venga dentro del código.
	assert.equal(cell(prose("corre `a | b` | c")), "corre `a \\| b` \\| c");
});

test("shorten corta en un espacio y termina en «…»; nunca parte una palabra ni un ID", () => {
	assert.equal(shorten("uno dos tres", 20), "uno dos tres");
	assert.equal(shorten("uno dos tres", 9), "uno dos…");
	assert.equal(shorten("uno dos tres", 8), "uno dos…", "si la palabra entra justo, queda entera");
	assert.equal(shorten("land-check · alta · texto largo", 22), "land-check · alta…", "sin separadores colgando");
	assert.equal(shorten("a\n\nb   c", 10), "a b c", "una sola línea");
	const id = "review:97a8fb8b-662c-430e-b479-36e71c92bee4:land-confirm-check-states";
	assert.equal(shorten(`${id} ${id}`, 100), `${id}…`, "el segundo ID no entra entero: no se muestra a medias");
	assert.equal(clipText("primera línea\nsegunda línea larga", 25), "primera línea\nsegunda…", "clipText conserva los saltos");
	assert.ok(!/[\ud800-\udbff]…$/.test(shorten("😀".repeat(20), 10)), "un emoji no queda partido");
});

test("shorten no deja un span de código abierto: lo cierra después de «…»; un backtick suelto no se toca", () => {
	// Antes: «`npm run test -- --grep x x x…» y prose() mostraba «\`npm run…», con el backtick escapado y suelto.
	const command = `\`npm run test -- --grep ${"caso ".repeat(40)}\``;
	const cut = shorten(command, 60);
	assert.ok(cut.length <= 60, cut);
	assert.match(cut, /^`npm run test -- --grep caso .*…`$/);
	assert.doesNotMatch(prose(cut), /\\`/);
	const mid = shorten("a.ts:1 · usa `changeLine(..., nested=false, con mucho más adentro)` y corta la ruta", 40);
	assert.ok(mid.length <= 40, mid);
	assert.equal(mid, "a.ts:1 · usa `changeLine(...…`", "el cierre ocupa lugar: corta una palabra antes");
	assert.equal(prose(mid), "a.ts:1 · usa `changeLine(...…`");
	assert.equal(shorten(`suelto \` acá ${"y ".repeat(30)}`, 30), "suelto ` acá y y y y y y y y…", "sin cierre en el original, no se inventa un span");
	assert.equal(shorten(`ya \`cerrado\` ${"y ".repeat(30)}`, 30), "ya `cerrado` y y y y y y y y…");
});

test("prose: un texto que empieza como viñeta, título o lista numerada no abre otro bloque dentro del ítem", () => {
	assert.equal(prose("- [x] hecho"), "\\- \\[x\\] hecho");
	assert.equal(prose("+ otra"), "\\+ otra");
	assert.equal(prose("* otra"), "\\* otra");
	assert.equal(prose("# título"), "\\# título");
	assert.equal(prose("### título"), "\\### título");
	assert.equal(prose("1. uno"), "1\\. uno");
	assert.equal(prose("2) dos"), "2\\) dos");
	assert.equal(prose("-x y #1"), "-x y `#1`", "sin espacio después no abre nada: queda igual");
	assert.equal(prose("a.ts:1 · - sigue"), "a.ts:1 · - sigue", "en el medio no abre nada");
});
