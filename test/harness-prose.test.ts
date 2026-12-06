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
