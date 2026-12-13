---
name: omi-flow-run
description: Corre un pedido de omi-code con OMI Flow (`/omi-flow #N`) en una pestaña de rex y lo lleva del issue al merge. Vigila el flujo, contesta solo las preguntas de rutina, consulta a la persona las que importan y, al final, propone issues con lo que falló de OMI. Claude Review corre solo, como un lente de `pr`: no se dispara a mano. Usalo siempre que pidan correr, implementar o resolver un issue «con omi», «con el flow», «en rex» o con `/omi-flow #N`, por ejemplo «corré el 150», «hacé el #151 con omi» o «probemos omi con este issue», aunque no nombren el skill.
---

# Correr un pedido con OMI Flow en rex

OMI hace el pedido: implementa, abre el PR, revisa con sus lentes, corrige y mergea. Vos lo manejás desde afuera, en una pestaña
de rex. Contestás lo rutinario, le traés a la persona las decisiones que importan y anotás lo que falla de OMI. Así cada pedido avanza el repo y además da feedback sobre la herramienta. Ese doble propósito es la razón de este skill.

Los scripts están en `scripts/`, al lado de este archivo. Correlos desde la raíz del repo principal
(`/home/chiche/workspace/omi-code`).

## 1. Antes de arrancar

- **El repo principal tiene que estar limpio** (`git status --short` vacío). El flujo copia al worktree nuevo lo que no está
  commiteado en el repo principal: un archivo a medio hacer terminaría en el PR.
- **OMI al día.** Compará `omi --version` con `gh release view --repo chichex/omi-code --json tagName`. Si está atrás, corré
  `omi upgrade` y decilo. El flujo corre con la versión de OMI de la pestaña: una vieja no tiene lo último del flujo.
- **El issue.** Tiene que estar abierto, y no ser #133: el PR diría `Closes #133` y cerraría la spec.
- **Un flujo anterior.** Si ya hay estado (`scripts/flow-state.py N`), no arranques otro. Mirá dónde quedó. Una pausa en una
  pregunta se retoma con `/omi-flow #N`, y retomar es el sí a esa pregunta: no lo hagas sin la persona si la pregunta era suya
  (ver la tabla).

## 2. Arrancar

```bash
rex window new omi-flow-N -c /home/chiche/workspace/omi-code --interactive --json -- omi
```

- El JSON trae `block_ids[0]`: es el block de todo lo que sigue. Anotalo.
- Esperá a que la pantalla muestre `Enter enviar` (`rex capture -b BLOCK --trim`).
- Mandá `rex send -b BLOCK '/omi-flow #N'` y después `rex send-key -b BLOCK enter`.
- `/omi-flow #N` es el sí a implementar: no pregunta. Arranca con el setup y los gates sobre la base.

## 3. Vigilar

Corré `scripts/watch.sh BLOCK N` en background. Avisa cuando el flujo pide una decisión, publica el comentario de una ronda, se pausa
o termina, y deja el estado y la pantalla. Abrir el PR no lo corta: no hay nada que hacer ahí. No mires la pantalla a cada rato: sólo gasta contexto. Después de contestar, volvé a correr `watch.sh`.

- **El comentario de una ronda** (de `plan` o de `pr`) no pide nada. Mirá en `flow-state.py N` los hallazgos y si `claude_review` quedó
  «sin revisar» (paso 5), anotá lo raro y volvé a correr `watch.sh`. Ejemplo: en #178, `claude_review` falló en la ronda 1 y recién se
  vio al final.
- **El campo de una indicación («c comenta») también lo corta:** mientras está abierto, el pie dice «Esperando decisión», como en una
  pregunta. Mandá la indicación y volvé a correr `watch.sh`.
- **Con `merge.auto` en `true` no hay tiempo de pausar antes del merge.** El merge sale segundos después del comentario de la última
  ronda (en #178, 12 s). Si esa ronda deja un `high` o un `critical` sin corregir, decíselo a la persona en el reporte. Si quiere
  verlo antes del merge, la perilla es `merge.auto: false`, y esa decisión es suya.

Mientras vigilás, anotá en una bitácora lo que veas raro de OMI, con su evidencia: qué pasó, dónde se ve (estado, pantalla, PR) y
qué esperabas. Es la materia prima del paso 7. Guardala en `.git/omi/bitacora-N.md` del repo principal: no se commitea y sobrevive a
un reinicio. La del flujo de #177 estaba en `/tmp` y se perdió con un corte de luz.

## 4. Qué hacer en cada parada

| Parada | Quién decide | Qué hacer |
|---|---|---|
| «¿Abro el PR draft?» | Vos | Mirá el commit (`git log`/`git diff --stat` en el worktree) y contestá **Sí**. |
| «¿Reviso el PR?» | Vos | **Sí**. La ronda 1 conviene siempre; la última sólo anota, así que tampoco cuesta nada. |
| «¿Lo corrijo?» | La persona | Consultala (paso 6). No aparece con el `flow.json` de este repo (`auto_fix` en `true`): la ronda se corrige sin preguntar. |
| «¿Mergeo el PR?» | La persona | Consultala, con las rondas, lo corregido y el CI. No aparece con el `flow.json` de este repo (`merge` con `auto` en `true`). |
| «¿Implemento este plan?» | La persona | Aparece cuando el triage dijo «con plan» (con el `flow.json` de este repo, `implementation` tiene `auto` en `false`). Consultala **mostrándole el plan** (paso 6): es la aprobación del plan antes del código. |
| «¿Implemento el pedido?» | La persona | Sin plan (el triage dijo «sin plan»), `/omi-flow #N` ya es ese sí y no aparece; sólo sale al retomar algo raro: consultá. |
| Una pregunta del Implementador (`omi_ask`) | La persona | Es una duda de diseño: pasásela tal cual, con tu recomendación. |
| Pausa por un error pasajero, después de un sí | Vos, una vez | Ver abajo. Si vuelve a fallar, es de la persona. |
| Cualquier otra pausa | La persona | Leé el motivo (`flow-state.py N`) y explicá qué pasó y qué proponés. No retomes sin su sí. |
| Terminado | Vos | Seguí con el paso 8. |

Con el `.omi/flow.json` de este repo, `plan` (Fase 5, #177) tiene `auto`, `auto_review` y `auto_fix` en `true`: con «con plan», el Planificador escribe el plan, sus
lentes lo revisan (hasta 2 rondas, cada una con su comentario en el issue) y lo corrigen solos, y nadie pregunta. Con «sin plan», `plan` se saltea y
`/omi-flow #N` es el sí a implementar. En el estado se ve como `step plan`; el issue muestra «Plan vN» en la sección de OMI y un comentario por versión y por ronda.
Si el plan tiene un problema, se arregla **mientras `plan` corre** (hasta su última revisión) comentando en el issue o editando el pedido: las personas con escritura cuentan en la ronda. **Editar la sección de OMI no cambia el plan**: el plan vive en el estado y OMI reescribe esa sección entera. Cuando aparece «¿Implemento este plan?» la última revisión ya terminó: un comentario o una edición nuevos entran recién en la ronda 1 de `pr`, y lo que quiera cambiar la persona del plan se contesta **Sí, con una indicación**, que le llega al Implementador junto al plan.

Con ese mismo `flow.json` (#173), `pr` tiene `auto`, `auto_review` y `auto_fix` en `true` y `merge` tiene `auto` en
`true`: «¿Abro el PR draft?», «¿Reviso el PR?», «¿Lo corrijo?» y «¿Mergeo el PR?» no aparecen. El PR se abre solo, se revisa solo,
se corrige solo y se mergea solo; vos vigilás y la persona decide si algo se pausa. Un repo con esas perillas en `false` pregunta, y
las filas de arriba dicen qué contestar.

**Una pausa por un error pasajero la retomás vos, una sola vez**, si se cumplen las tres cosas:
- **El error es pasajero.** El motivo dice HTTP 500, 502, 503 o 504, `timeout`, `connection reset` o `secondary rate limit`.
  Un 4xx, un gate que falla o un conflicto no lo son.
- **El step ya tenía su sí.** La primera línea de `flow-state.py N` dice `aprobado <step>` con el step actual. Si no, retomar
  sería el sí a su pregunta (decisión 39 de #133), y esa decisión puede no ser tuya.
- **No es una pausa con Esc ni un No.** Esas las pidió alguien.

Ejemplo: en #150, `gh pr create` devolvió un 503 después del Sí a «¿Abro el PR draft?». El estado decía `step pr · aprobado pr`.
Antes de retomar, mirá que lo que falló no haya llegado igual (`gh pr list --head <rama>`). Después retomá con
`/omi-flow #N` y avisale a la persona qué pasó. Si el mismo error vuelve, consultala: ya no es pasajero. Cuando OMI reintente
solo (#155), esta regla casi no va a hacer falta.

Para contestar, usá `scripts/answer.py`, que verifica la pregunta antes de tocar nada:

```bash
scripts/answer.py BLOCK --expect "¿Abro el PR draft?" --option "Sí"
scripts/answer.py BLOCK --expect "¿Lo corrijo?" --option "Sí, con una indicación" --text "…"
```

Las opciones desde la v0.51.0 son **Sí**, **Sí, con una indicación** y **No**. **No** pausa, salvo en «¿Reviso el PR?», donde
saltea la revisión. **Esc** pausa siempre. Una pestaña con una versión anterior dice Seguir, Comentar, Saltar y Pausar.

## 5. Claude Review

Claude Review y los lentes de OMI leen el repo (los de OMI, en el commit revisado y con `read`, `grep` y `ls`), pero con otro modelo,
otras instrucciones y otro contexto: encuentran cosas distintas, y juntos encuentran más que cada uno por separado (en #167 los lentes dieron
0 hallazgos y Claude Review, 4). Desde la Fase 4b (#174) corre como un lente de `pr` (`claude_review` en el `flow.json`), en cada ronda y junto con los demás lentes:

- **No lo dispares a mano.** OMI lo dispara solo (`gh workflow run claude-review.yml -f pr=<N> -f sha=<HEAD revisado> -f correlation_id=…`),
  espera su run hasta 25 minutos y baja su artefacto. No publica nada en el PR: sus hallazgos salen en el comentario de la ronda
  como `claude_review`, pasan por el verificador y abren ronda como los de cualquier lente.
- **Lo que tenés que mirar:** el comentario de la ronda. Si dice «Lentes sin resultado: `claude_review`», el workflow falló o no terminó
  a tiempo (el motivo está ahí) y la ronda siguió sin él; anótalo en la bitácora (paso 7). Una nota dice si corrió con un workflow que no
  es el de la base fijada del flujo.
- **Sus hallazgos los corrige el Implementador**, en la ronda, como los de los lentes: no hay que sumarlos con una indicación.
- **No corrijas a mano en la rama del flujo.** Un commit tuyo mueve el HEAD, y `merge` mergea sólo el commit que pasó sus gates
  (decisión 33 de #133). El flujo se pausaría y el merge terminaría en GitHub.
- **No dispares `claude-review.yml -f pr=N` a mano mientras corre el flujo.** Ese modo publica sus comentarios en el PR y repite lo
  que el lente ya revisó.

## 6. Cómo consultar a la persona

Que pueda decidir sin abrir nada:

- La pregunta, como la muestra OMI, en un bloque de texto.
- Lo que hace falta para decidir:
  - En «¿Implemento este plan?», **el plan**: su encabezado («Plan v2 · 5 pasos · issue #42»), los pasos con sus archivos, los tests y lo que decidió el
    Planificador solo («Decisiones»), tal como están en la sección de OMI del issue (o en el comentario de la última versión si no entró en el cuerpo), más lo que
    cambió entre versiones y las notas de la última ronda de `plan` (lo que los lentes marcaron y el plan no cambió). Contestar **Sí, con una indicación** le
    pasa la indicación al Implementador junto al plan; no reabre el plan ni crea una versión.
  - En «¿Lo corrijo?», los hallazgos agrupados por problema (los lentes repiten: 9 hallazgos pueden ser 3 problemas), con los
    de `claude_review` incluidos.
  - En «¿Mergeo el PR?», las rondas, qué se corrigió y el CI.
- Las opciones, qué hace cada una y cuál recomendás, con el porqué.
- Una pregunta cerrada al final. Ejemplo: «¿Contesto **Sí** y que corrija los 3 problemas?».

Contestá sólo después de su sí. Su sí vale para esa pregunta, no para las que siguen.

## 7. Feedback sobre OMI

Al terminar el flujo, mostrale a la persona la bitácora: cada problema con su evidencia y qué issue abrirías. Ejemplos de lo que
vale anotar:

- Un bug: «la ronda 2 tomó como pedidos 4 respuestas que decían "Corregido"».
- Ruido: «5 lentes dieron el mismo hallazgo».
- Una severidad que no se sostiene: «`critical` para una frase de los docs».
- Un texto confuso, una espera larga, algo que tuviste que hacer a mano.

Abrí sólo los issues que elija. Antes de abrir uno, buscá si ya existe (`gh issue list --search …`): si existe, sumale la
evidencia en un comentario. Un issue nuevo sigue el formato de la casa, como #148, #150 o #151:

- «Sale de …»: el flujo y el PR donde se vio.
- **Qué pasa**, con la evidencia.
- **Qué tiene que pasar**, con ejemplos.
- **Decisiones (vetables).**
- **Dónde va.**
- **Cuándo.**

## 8. Al terminar

1. **Confirmá el merge:** `gh pr view <PR> --json state,mergeCommit` y el estado `done` del flujo. El flujo ya borró su worktree.
2. **El release:** esperá el workflow `Release` de `main` y anotá la versión (`gh release list --limit 1`).
3. **Los comentarios del PR no se responden a mano.** OMI trata dentro de la ronda los comentarios de las personas con permiso de
   escritura. A un pedido le contesta «Corregido en `abc1234`» o «No lo cambio porque …». No contesta los que sólo informan o aprueban,
   como un «LGTM», ni los de personas sin escritura. Los hallazgos de `claude_review` salen en el comentario de la ronda, no como
   comentarios sueltos. Un pedido puede estar en tres lugares, y OMI lee los tres (`src/flow/github-comments.ts`):
   - los comentarios generales: `gh pr view <PR> --json comments`;
   - los comentarios en líneas del diff: `gh api repos/chichex/omi-code/pulls/<PR>/comments`;
   - el texto de las reviews: `gh api repos/chichex/omi-code/pulls/<PR>/reviews`.

   Si un pedido de una persona con escritura quedó sin respuesta, anótalo en la bitácora (paso 7) en vez de contestarlo vos: una
   respuesta tuya duplicaría la de OMI o diría «Corregido» de algo que la ronda decidió no cambiar.
4. **Limpieza:**
   - La rama del flujo, local y en GitHub, si su commit es el head del PR mergeado (`git branch -D`, `git push origin --delete`).
   - La pestaña: `rex window ls` para el id, y `rex window close <id>`.
5. **`omi upgrade`**, para que el próximo flujo corra con lo que se acaba de mergear.
6. **Proponé actualizar #133** si el pedido era una fase o cambió algo de la spec. No lo hagas sin el sí de la persona.
7. **El reporte:** qué se mergeó, la versión, lo que quedó pendiente y la bitácora del paso 7.
