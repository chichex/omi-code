// Severidad de los hallazgos de las revisiones y con qué criterio la elige el que revisa. Sin criterio en el prompt, el
// reviewer marcaba todo low. Lo usan los lentes de `pr` de OMI Flow (#143) y Claude Review (scripts/review/).
/** Va en el system prompt del reviewer y en las instrucciones del material. Sólo texto: el schema de
	* salida (omi-review-v1) no cambia. Cada nivel con un ejemplo, para que no dependa del gusto del modelo. */
export const SEVERITY_CRITERIA = [
	"Severidad de cada hallazgo, con este criterio; no la infles ni la desinfles:",
	"- critical: seguridad, pérdida de datos, o un merge o una entrega indebidos. Ej.: un token que queda escrito en un log; un merge que se saltea el check requerido.",
	"- high: bug en el camino principal, o un caso de la receta que no se cumple. Ej.: el comando principal falla con la entrada de siempre.",
	"- medium: bug en un caso borde, o un contrato o una documentación que contradice al código de forma que engaña. Ej.: con la lista vacía devuelve undefined; la doc dice que reintenta y el código no.",
	"- low: redacción, estilo, nombres o sugerencias. Ej.: renombrar una variable; un comentario poco claro.",
	"- unknown: sólo si no alcanza la información para juzgarlo.",
	"El nivel sale de lo que el cambio hace, no de lo peor que podría pasar si otra cosa fallara: una frase de la documentación o un comentario no es critical, ni siquiera cuando habla de un merge o de seguridad (a lo sumo medium, si engaña). Ej.: un texto de los docs que compara mal dos teclas es medium.",
	"Un hallazgo low no se corrige: queda anotado en el PR y no abre una ronda de corrección. Por eso un bug no es low, y una sugerencia no sube a medium.",
].join("\n");
