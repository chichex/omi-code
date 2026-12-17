# OMI Flow

El flujo de desarrollo de OMI: del pedido al merge, en la sesión actual del chat. La spec y las fases están en
[#133](https://github.com/chichex/omi-code/issues/133). Este documento describe lo que corre hoy; el resumen está en el
[README](../README.md#omi-flow).

Reemplaza al harness de desarrollo anterior (`/omi-work`, `/omi-foundations`, la pestaña Progreso), que se borró en la Fase 8
de #133. Su código y su documentación quedan en la historia de Git, hasta el tag `v0.47.1`.

## Cómo se usa

Nada arranca solo: el chat es libre y el agente no tiene una tool para empezar un flujo. Lo empieza la persona.

| Comando | Qué hace |
|---|---|
| `/omi-flow #42` | Toma el issue 42. Si ya tiene un flujo, lo retoma. **Enter** en la pestaña Issues hace lo mismo |
| `/omi-flow https://github.com/<dueño>/<repo>/issues/42` | Lo mismo que `/omi-flow #42`, si el link es del repo de la sesión |
| `/omi-flow arreglá el login` | Toma ese texto como pedido y arranca. El issue se crea recién al terminar `disambiguation` |
| `/omi-flow` | Retoma el flujo pausado de la sesión. Sin uno, toma el chat de la sesión como pedido (tus mensajes y las respuestas del modelo desde el último flujo), **si lo confirmás**: la pregunta muestra el título y el tamaño, porque el chat va entero a un issue de GitHub. Sin pantalla, no arranca |
| `/omi-flow status` | En qué step está y qué espera. Un pedido que todavía no tiene issue figura como «Flujo nuevo» |
| `/omi-flow stop` | Pausa el flujo y vuelve al repo principal. `/omi-flow #N` lo retoma; no borra nada. Un pedido que todavía no tenía issue se descarta: no hay con qué retomarlo |

El link vale entero, con sus variantes: `/` al final, `#issuecomment-…`, `?…`, `http://` o `www.`. También con lo que queda
pegado al copiarlo de una oración o de Markdown: `….`, `…,`, `<…>` o `(…)`. Un link de otro repo, de un PR o de otra página
de GitHub (como un archivo) no crea ni retoma nada, y dice por qué. Un texto que lleva un link adentro sigue siendo un pedido.

Una sesión tiene un solo flujo a la vez. Mientras corre, un panel tapa el editor y dice qué corre y desde cuándo:

```text
◐ Analizando · Flow #143 · implementation
  npm test (2 de 3) · 0:42
  Esc pausa · c comenta
```

Con el panel no se escribe en el chat, no corren comandos y no se abren otras vistas; el chat de arriba se sigue viendo.
Sólo responden dos teclas:

- **Esc** pausa el flujo. Si el Implementador tiene el turno, lo corta. Vuelve el editor y `/omi-flow` lo retoma; un step con
  `auto: false` que todavía no llegó a preguntar, pregunta (ver Perillas y pausas).
  Si la pausa no se puede guardar (por ejemplo, porque otro proceso tiene el estado del flujo), la sesión lo suelta como
  `/omi-flow stop`: vuelve al repo principal y avisa por qué.
- **c** pide una indicación. Le llega al Implementador si está trabajando, o al step siguiente si OMI corre algo por su
  cuenta. Las de antes del PR van en su cuerpo; las de después quedan en el estado del flujo y le llegan al Implementador en la próxima corrección de `pr`. El flujo sigue mientras
  escribís: si llega a una pregunta, la pregunta espera a que termines; si termina, OMI avisa que no anotó el texto. Si le
  llega al Implementador mientras corren los gates de su cierre, el step no se cierra: la atiende y vuelve a cerrar.

Las preguntas de OMI bajan el panel mientras esperan la respuesta. Con el flujo pausado o terminado no hay panel.

## Qué pasa al arrancar

1. **Base.** Hace `fetch` y fija el commit de `origin/main`. De esa base salen el worktree y el `.omi/flow.json` que vale para
   todo el flujo: un cambio en `main` rige recién en el flujo siguiente.
2. **Issue.** Con `#N`, lee el issue. Con un texto o con el chat, **todavía no hay issue**: el pedido queda en un estado provisorio
   (`<git-common-dir>/omi/flow/draft-<id>.json`) y `disambiguation` crea el issue al terminar; ahí el estado pasa a `<N>.json`. Si el
   `.omi/flow.json` o la base fallan, no queda nada creado. El pedido en texto se guarda **tal cual**, sin recortarle los espacios ni los saltos; con el issue
   nuevo no puede pasar de 50 000 caracteres: es un límite de OMI, que le suma su sección para quedar bajo los 65 536 caracteres que documenta GitHub.
   Ese límite no se aplica a un issue que **ya existe**: GitHub aceptó uno de 72 361 caracteres (#133). Para un issue nuevo, OMI tapa el título elegido
   antes de abreviarlo a 80 caracteres. En los prompts se tapan los secretos del título y del cuerpo sin reescribir el pedido original en GitHub. Salvo para
   el Implementador, el límite del pedido en el prompt es de 120 000 caracteres **después del tapado**; lo que queda afuera se avisa con «… (+N caracteres)».
3. **Worktree.** Sale con el issue: `<repo>-worktrees/omi-<N>`, en la rama `omi/<N>-<slug>`. El slug se arma a partir del título tapado.
   Al retomar, se conserva la rama guardada. Si el repo principal tiene cambios sin commitear, los lleva al worktree y avisa. Con un
   pedido en texto, se crea al terminar `disambiguation`; hasta entonces la sesión
   sigue en el repo principal. De lo que el repo principal tiene sin commitear se llevan **sólo los archivos que ya estaban al arrancar el pedido** (el estado los
   anota): lo que cambia después, mientras `disambiguation` pregunta, no es de este pedido, queda donde está y OMI avisa.
4. **Sesión.** La sesión queda atada al worktree: `read`, `edit`, `write`, `grep`, `find`, `ls` y `bash` trabajan ahí, y las
   tools de archivos rechazan rutas de afuera, también las absolutas y las que salen por un symlink. La bienvenida, el pie y la
   lateral muestran el flujo y su worktree.

## Steps

Los steps corren en el orden de `.omi/flow.json`. Hoy existen `disambiguation`, `triage`, `plan`, `implementation`, `pr` y `merge`; los que todavía
no existen (`ship` y los steps propios) se saltean con un aviso y quedan anotados en el estado.

- **`disambiguation`.** Corre siempre y no tiene perilla. Pregunta sólo lo que no está claro:
  1. **El pedido.** Es una de tres cosas: el texto de `/omi-flow arreglá X`; el issue de `/omi-flow #N` (su cuerpo, sin la sección de OMI, y sus
     comentarios); o el chat, con `/omi-flow` sin texto y sin flujo pausado (los mensajes de la persona y las respuestas del modelo de la sesión **desde la
     última ancla de un flujo**: lo de un flujo anterior, con el trabajo de su Implementador, no cuenta; OMI lo publica con los secretos tapados y cada mensaje en un
     bloque de código, hasta 40 000 caracteres: entra siempre el último mensaje de la persona, después los más nuevos, el que no cabe va cortado con su marca
     «… (+N caracteres)» y el texto dice cuántos quedaron afuera). Los comentarios del issue cuentan si son de personas con permiso de
     escritura, con la misma regla que en `pr`: los de OMI y los de apps no. Al leer esos comentarios, OMI tapa los secretos antes de colapsar el relleno y de recortar. Entran los 100 más nuevos y cada uno hasta 4 000 caracteres, con su marca si se corta, y lo
     que queda afuera se dice a quien lo recibe. Los que entran no vuelven a contar como hallazgos en `pr`. Con un issue, las llamadas reciben también su **título**,
     delante del cuerpo: puede ser lo único que dice qué se pidió.
  2. **Exploración.** Una llamada aislada con el modelo de la fila **Exploración** de Perfiles lee el repo en la base fijada (`origin/main`) con `read`,
     `grep` y `ls`, las tools de los lentes, y devuelve qué partes toca el pedido. Ej.: «El typo está en `README.md:12`; no hay otro lugar con ese texto».
  3. **Inferencias.** Otra llamada aislada, con el modelo del Orquestador, recibe el pedido y la exploración y devuelve lo que hay que suponer. Cada
     inferencia lleva su tipo (`what`, qué; o `how`, cómo), el texto, la confianza (de 0 a 100) y las opciones que evaluó, la recomendada primero. El prompt
     trae una guía de puntuación: lo que el pedido dice explícitamente vale 100, una convención que el repo ya sigue en todos lados vale más de 90, y algo
     irreversible o de seguridad baja la confianza del cómo: una duda de ese tipo no pasa de 60 mientras el pedido no la responda (si el pedido da la respuesta, el tope no rige y vale 100).
     Una confianza con decimales se redondea hacia abajo (79,6 contra un umbral de 80 pregunta). **Lo que el pedido decide no se pregunta**: una sección «Decisiones (vetables)» del pedido son decisiones
     tomadas («vetable» quiere decir que la persona puede cambiarlas después, no que estén abiertas), y su respuesta vale 100 aunque toque datos o seguridad. Una inferencia que el pedido responde trae,
     además, `quote` (opcional): la frase del pedido que la responde, copiada tal cual (de un comentario, sin los escapes de JSON con que el modelo lo lee).
  4. **Preguntas.** Primero OMI comprueba las citas, sin fiarse del puntaje: busca cada `quote` en lo que vio el modelo, normalizando sólo los espacios. Cuentan el título del issue y su cuerpo
     (cada uno por separado, hasta donde entra en la llamada y sin la marca de corte) y el texto de cada comentario que cuenta (tal cual o con los escapes de JSON, `\"` y `\n`, con que lo ve el
     modelo), sin cruzar de un texto a otro; no cuentan la exploración, los avisos de OMI ni los autores. Con un pedido tomado del chat, cuenta cada mensaje de la persona por separado: no las respuestas del modelo, ni los rótulos
     («**Persona**», «**Modelo**»), ni el aviso del principio, ni la marca de un mensaje cortado. La cita tiene que tener al menos tres palabras, estar de corrido tal cual (en un párrafo o en un
     encabezado, con el Markdown como está) y, ya limpia (en una línea, sin controles y con los secretos tapados), medir hasta 1 000 caracteres: si pasa, se ignora, no se recorta. Una cita de un comentario que sólo coincide con los escapes de
     JSON se lee sin ellos antes de contar las palabras, tapar los secretos y guardarla. OMI tapa la cita antes de juntar los espacios y vuelve a taparla después, antes de medirla: lo que queda en el estado es la cita tapada, no su forma escapada. Con una cita así la
     inferencia queda **resuelta por el pedido** con la recomendada, sin preguntar y sin mirar su confianza (que queda como la dio el modelo); la cita se guarda en la resolución y la sección del
     issue la muestra. Sin cita, o con una que no está en el pedido, la cita se ignora y **vale el umbral**: OMI pregunta las que están **bajo el umbral** (`settings.confidence.what` o `.how`, según el tipo), de a una, con sus opciones y
     «Escribir otra respuesta», como `omi_ask`; **Esc** pausa. Las que están en el umbral o arriba las decide OMI con la recomendada y las anota. Un pedido sin
     nada bajo el umbral no pregunta; igual anota en la sección lo que decidió OMI o lo que ya decía el pedido, y el aviso cuenta por separado unas y otras. La respuesta lleva, de la opción elegida, lo que implicaba (con un
     label corto, «Sí», se perdería), tanto en la sección como en lo que reciben los steps que siguen; lo que la persona escribe con sus palabras se guarda con los
     secretos tapados.

     | Con `what: 90` y `how: 60` | Confianza | Resultado |
     |---|---|---|
     | ¿El botón va en el header? (qué) | 75 % | Pregunta |
     | ¿Uso zod o typebox? (cómo) | 75 % | Decide y lo anota |
     | ¿Las filas nuevas heredan las claves viejas? (cómo), con una cita que está en el pedido | 55 % | Lo decide el pedido, sin preguntar |

  5. **El issue.** Al terminar, si el pedido no era un issue, **recién ahí lo crea**, con el pedido arriba, tal cual. Si era un issue, actualiza su sección de OMI.
     En los dos casos la sección lleva cada inferencia con lo que contestó la persona, lo que ya decía el pedido o lo que decidió OMI (ver [La sección de OMI en el issue](#la-sección-de-omi-en-el-issue)).
  6. **Los steps que siguen** (`triage`, el Implementador, los lentes y el verificador) reciben el pedido, los comentarios y las inferencias resueltas.

  Para escribir la sección de OMI (en `disambiguation` y en `triage`) OMI **no mide el cuerpo del issue contra un tope supuesto**: intenta la edición y, si GitHub la rechaza por largo, el flujo pausa con el motivo que dio GitHub (sin controles de terminal y con los secretos tapados). Nada se da por publicado: `/omi-flow` la reintenta, sin repetir las llamadas que ya quedaron guardadas.

  Las llamadas son **aisladas, no turnos del chat**, con el plazo y los reintentos de un lente (10 min por intento, hasta 3); las preguntas las hace OMI, no el
  modelo. Una que sigue sin resultado (error del proveedor, plazo vencido o formato inválido) pausa el flujo con el motivo, sin crear el issue; `/omi-flow` lo reintenta
  desde donde estaba. Cada parte queda guardada apenas la hay: retomar **no vuelve a explorar, inferir ni preguntar lo que ya se contestó**. Esc en una pregunta pausa sin
  crear el issue y `/omi-flow`, en la misma sesión, la vuelve a hacer. Sin pantalla (print o RPC), una pregunta pausa el flujo con la pregunta en el motivo; retomarlo
  sigue siendo el sí del arranque, igual que con Esc. **El número del issue creado se guarda en el estado apenas GitHub lo confirma**: si falla algo después (leerlo, guardar el
  flujo, preparar el worktree), `/omi-flow` sigue con ese issue y no crea otro. `/omi-flow stop` sobre un pedido sin issue lo descarta; si el issue ya se había creado, dice cuál es
  y `/omi-flow #N` lo toma.
- **`triage`.** Una llamada aislada, con el modelo del Orquestador, decide «con plan» o «sin plan», con el motivo. Ej.: «Sin plan: es un cambio de una línea en `README.md`».
  Recibe el pedido, los comentarios y las inferencias resueltas. El resultado va a la sección de OMI del issue y al estado. Con «con plan» corre `plan`; con «sin plan»
  `plan` se saltea y queda anotado, con lo que dijo el triage. Con `auto: false` **corre y muestra el resultado** («Triage: sin plan · es un cambio de una línea.
  ¿Sigo sin plan?»): **Sí** sigue y **No** pausa; retomar con `/omi-flow` es el sí a esa pregunta y no vuelve a correr el triage. Con `auto: true` no pregunta.
- **`plan`.** Con el triage en «con plan» y `plan` en `.omi/flow.json`, un **Planificador** escribe un plan antes de implementar; con
  «sin plan» se saltea y lo dice. **Sin `triage` en el flujo, `plan` corre siempre**: quien lo puso en su `flow.json` lo quiere y nadie dijo que no. Corre entonces el Planificador, los lentes de `plan` (si hay) revisan y, con `implementation` en `auto: false`, la aprobación pide «¿Implemento este plan?». Un plan que ya se escribió se retoma aunque el triage diga «sin plan».
  Ver [Rondas de `plan`](#rondas-de-plan). Es una **llamada aislada**, no una sesión de Pi: con el modelo de la fila **Planificador** (vacía, el del Orquestador),
  lee el repo en la base fijada con `read`, `grep` y `ls` (las tools de los lentes), **no edita archivos, no corre comandos y no pregunta**: lo abierto ya lo preguntó `disambiguation`, y lo que
  decide solo va en la sección **Decisiones** del plan, donde lo ven los lentes y la persona (que lo cambia con un comentario en el issue). Dos clases de decisión llevan una **marca fija** al comienzo del texto: **«Amplía el pedido: …»** (suma algo que no piden el pedido, las respuestas ni las indicaciones de la persona; **lo que hace falta para cumplir el pedido** —sus tests, la documentación que el cambio deja desactualizada— **no amplía nada y no lleva marca**) y **«Se aparta de la respuesta a iN («lo que se contestó»): …»** (se aparta de lo que contestó la persona o de lo que el pedido ya decidía; la persona no ve los ids, así que la marca cita la respuesta con pocas palabras y en una línea; el paréntesis no tiene tope de largo). Elegir otra cosa que lo que OMI decidió con la recomendada no es apartarse: va en Decisiones con su porqué, sin marca. Recibe el pedido, sus comentarios, las
  inferencias resueltas, el triage y las indicaciones. Con `auto: false` pregunta antes («¿Escribo el plan?», optativa: **No** saltea el plan y sigue); el `/omi-flow` que arranca el flujo es
  ese sí, así que con «con plan» el primer step que lo usa es `plan` y `implementation` pregunta «¿Implemento este plan?» si tiene `auto: false`.
- **`implementation`.**
  1. OMI corre el `setup` y los `gates` sobre la base, antes de tocar código. Así se sabe qué ya estaba en rojo. Pueden tardar
     minutos: el chat y el pie muestran qué comando corre («npm test (3 de 3)»). Cada comando espera su turno en la cola de checks
     del repo, para no correr dos `npm test` de distintos worktrees a la vez.
  2. Trabaja el **Implementador**, con el modelo de su fila en Perfiles (o el del chat, si está vacía). Lee y edita el worktree,
     sin bash. Tanto al arrancar como al corregir una ronda de `pr`, recibe todo el título y el cuerpo disponibles con los secretos tapados, sin el recorte adicional a 120 000 caracteres. Tiene tres tools:
     - `omi_flow_gates`: corre los gates (o el setup) y devuelve la salida de los que fallan. No gasta intentos.
     - `omi_flow_git`: status, commits del flujo y diff contra la base.
     - `omi_flow_done`: cierra el step. OMI corre los gates; si pasan, commitea con el mensaje del Implementador, sin hooks. Si
       no, gasta un intento y le devuelve la salida. Al agotar `max_attempts`, el flujo se pausa.
  3. El commit lleva lo que cambió el Implementador. Lo que dejaron el setup y los gates (coverage, builds) queda afuera y se avisa.
  4. Con un plan, el Implementador recibe el **plan vigente** (la última versión) y las **notas de la última ronda de `plan` que de verdad se revisó** (no salteada, con algún lente con resultado): lo que los lentes o las personas marcaron y el plan no
     cambió (un `low`, o lo que el Planificador rechazó con su porqué). Si la persona salteó la revisión de la v2, las notas son las de la ronda real anterior; si la última revisión real no dejó notas, no se rescatan las de rondas más viejas.
     El texto dice que los lentes lo revisaron **sólo si hubo revisión** de esa versión (`plan` sin lentes, o una revisión salteada, se dicen: «Ningún lente lo revisó»), igual que para los lentes de `pr`.
     **Una indicación de la persona pesa más que el plan**: si lo contradice, el Implementador sigue la indicación y deja dicho en el resumen en qué se apartó del plan. Las indicaciones que la persona dio durante `plan` también le llegan, y van en el cuerpo del PR.
     Con `auto: false`, antes pregunta **¿Implemento este plan?** con una **vista parcial** del plan: el encabezado («Plan v2 · 5 pasos · issue #42»), hasta 10 pasos con sus archivos, la cantidad de tests y sus archivos (no el texto de cada uno), las decisiones del Planificador (**las marcadas primero, todas**, aunque pasen de 4; las demás completan hasta 4; cada línea cortada a 110 caracteres) y el link al plan entero (su comentario; si no lo tiene, el issue, donde la sección de OMI lo lleva). **Si se cortó algo** (pasos, decisiones o líneas), una línea lo dice y reemplaza al «… y N más»: «Muestra 10 de 14 pasos y 4 de 6 decisiones; líneas cortadas a 110 caracteres; los tests están resumidos.»; con cinco marcadas entre siete decisiones, «Muestra 10 de 14 pasos y 5 de 7 decisiones; los tests están resumidos.» (cuenta las decisiones que muestra). Un plan que entra completo no lleva ese aviso. Si se muestran todas las decisiones (por ejemplo, cinco marcadas y nada más), el aviso no menciona decisiones omitidas, pero sigue si se cortaron pasos o líneas. Las marcas se reconocen por el comienzo exacto del texto y la vista no las resalta: sólo cambia el orden. Las respuestas son **Sí**,
     **Sí, con una indicación** (le llega al Implementador junto al plan, sin reabrir el plan ni crear una versión) o **No** (pausa). Sin plan, la pregunta es «¿Implemento el pedido?» y usa el sí del arranque.
- **`pr`.** Push del commit y PR draft con `Closes #N`, titulado con el commit. Si la rama ya tiene PR, lo reusa: un corte no
  abre otro. Con lentes en `pr`, después corren las rondas de revisión (ver [Rondas de `pr`](#rondas-de-pr)).
- **`merge`.** Lo hace OMI, como `pr`:
  0. Con lentes en `pr`, mira los comentarios de personas con escritura que ninguna ronda trató (los que llegaron después de la
     última, o los que no entraron en ella: una ronda toma hasta 50), antes de pasar el PR a listo y de nuevo antes del PUT. Si
     quedan rondas, el flujo vuelve a `pr` para otra, y `merge` vuelve a preguntar aunque ya tuviera el sí: el commit puede cambiar.
     Si no quedan, sigue y los anota: los responde en el PR con el motivo. Antes los clasifica el verificador, en una llamada propia
     (ver *Clasificación*, en [Rondas de `pr`](#rondas-de-pr)), **en lotes de 50 hasta agotar los pendientes**: uno que no pide nada
     («Corregido en `abc1234`») no abre otra ronda ni se responde; queda anotado en la ronda y, cuando el comentario de la ronda y el cuerpo
     del PR ya lo muestran, en los ids procesados; y OMI avisa. Después
     **vuelve a leer** los comentarios, y si llegó uno mientras clasificaba lo trata igual, **hasta que una lectura no encuentre nada nuevo**:
     el tope es de tiempo (el mismo plazo que la espera del CI, 30 min), no de lecturas, y se mira **antes de cada lote**. Si se llega al tope
     con comentarios sin tratar, el flujo **pausa** en vez de mergear, y lo que no se trató no se marca.
     Con otra ronda por delante, basta que entre uno para volver a `pr`: la clase de cada uno queda en el estado y esa ronda no lo
     clasifica de nuevo. Un comentario que no pide nada también se ve en la ronda que ya está publicada (OMI **edita su comentario**) y en
     el cuerpo del PR, que OMI actualiza; **sólo cuando los dos lo muestran queda como leído**: si GitHub falla, la próxima lectura lo vuelve a
     mostrar (sin repetirlo en la lista ni volver a clasificarlo). Si OMI no puede comprobar quién es (GitHub no dice el usuario de `gh`) y el comentario de la ronda ya está, no se sabe si es suyo:
     ni lo edita ni publica otro, y **pausa** (no mergea) con el mensaje de la regla de la cuenta (ver *Un comentario por ronda*). Una respuesta tardía que quedó pendiente por esa pausa se completa al retomar, antes de leer: su comentario ya está en los ids procesados.
     En un flujo **con plan**, esta lectura incluye los comentarios del issue: lo que `plan` (trata hasta 150 por revisión) y las rondas de `pr` (50 por vez) no alcanzaron a tratar queda sin marcar y entra acá.
     **Ante un tope, pausa** con el motivo, y no mergea con un pedido sin tratar (mergearlo en GitHub también cuenta): sin otra ronda, si la
     última ya tiene 500 hallazgos, el estado no tiene lugar para los pedidos que sobran; y si la lista de lo que no pide nada ya tiene 200,
     los que no entran no se marcan como leídos.
  1. Mira el PR. Si ya está mergeado (en GitHub, o por un corte entre el merge y el guardado), el step termina bien y anota el
     commit del merge, sin volver a mergear. Si se cerró sin merge, el flujo termina con ese motivo, sin error. Si avanzó a
     otro HEAD, pausa: OMI mergea sólo el commit que pasó los gates.
  2. Desde la primera lectura, antes de preguntar, guarda los checks vistos para el SHA revisado. La identidad es **nombre del workflow y del check**:
     si dos workflows tienen el mismo nombre y job, cuentan como uno. Cada lectura suma los checks nuevos y no borra los ausentes; el registro se conserva al retomar el mismo SHA.
     Con `auto: false`, salvo que ya tenga tu sí (ver Perillas), muestra el CI y el conflicto si lo hay, y pregunta **Sí** o **No** (pausa). El sí queda guardado.
  3. Si GitHub confirma que el PR choca con main, pausa sin pasar a listo ni reintentar CI. Resolvé el conflicto o mergeá en GitHub y
     retomá con `/omi-flow`. OMI no toca la rama. Si no hay conflicto confirmado, pasa el PR draft a listo.
  4. Espera el CI hasta 30 min, mirando cada 20 s; si aparece un conflicto, pausa. Para seguir, **todos los checks guardados tienen que verse en verde en la misma lectura**.
     Uno ausente sigue pendiente y el plazo vencido lo nombra. Un check en curso sin inicio prevalece sobre uno terminado con la misma identidad.
     Si todos están en verde pero la lectura llegó en el vencimiento o después, pausa por **CI fuera de plazo**. Si nunca se vio ningún check, puede seguir tras un minuto sin checks.
     Un error pasajero de lectura de `gh` se reintenta; uno definitivo corta el sondeo. Se toleran hasta dos respuestas seguidas inválidas. Si la lectura al vencer es inválida,
     la pausa dice que no se pudo confirmar el CI y sólo nombra como pendientes los de la última lectura válida.

     Con el **Sí** de `merge` o con `auto: true`, una vez que todos los checks terminaron, OMI puede pedir una sola ronda de `--failed`, una vez por run.
     Antes de reservar la ronda o mandar pedidos, confirma en GitHub que **cada run** fallido pertenece al SHA revisado. Si falta un run o no se puede confirmar su commit, pausa nombrando los fallos y no reintenta ninguno.
     Antes del primer pedido, guarda el SHA y, por cada rojo que motivó el reintento, el enlace y el inicio. El check reintentado sigue pendiente, aunque figure en verde,
     si no trae inicio o si conserva el enlace y el inicio anteriores. Con un inicio informado, un enlace distinto (incluso si desapareció) o un inicio distinto cuentan como una observación nueva.
     Un rojo nuevo o un pedido que no se pudo confirmar pausan con el motivo. Al retomar, OMI exige ver en verde una observación nueva de cada check reintentado y no repite los pedidos.
     Si el estado anterior ya registraba el reintento para ese SHA pero no qué checks fallaron, pausa: revisá el CI y mergeá en GitHub.
  5. Después de tratar los comentarios tardíos, **relee el PR como última consulta antes del merge**. Con el mismo plazo, exige el CI completo en verde (o que siga vacío si nunca vio checks y ya pasó la gracia).
     Si cambió el CI y ya no cumple, pausa con el motivo, sin volver a esperar ni pedir un reintento en esa ejecución. Un comentario que llega entre esa última revisión de comentarios y el merge puede quedar afuera.
  6. Mergea con el `method` de settings y el SHA revisado: si el PR avanzó, GitHub lo rechaza. Nunca con bypass de admin. Si
     GitHub no puede mergear (protección de la rama, conflictos, permisos), pausa con su motivo. El merge se confirma leyendo el
     PR, nunca repitiendo el pedido. El commit del merge queda en el estado para `ship`.

Al terminar, la sesión vuelve al repo principal. Si el PR se mergeó o se cerró, borra el worktree; la rama queda con sus
commits. Si el worktree tiene cambios que no son del flujo, no lo borra y avisa con la ruta. Lo que dejaron el setup y los gates
no cuenta como cambio de la persona. Un flujo sin `merge` termina en el PR draft y su worktree queda.

**No es un sandbox.** Que el Implementador no tenga bash quiere decir que no elige comandos: los de `setup` y `gates` salen de
`.omi/flow.json`. Pero esos comandos corren el código del worktree, que el Implementador edita, con tus credenciales. Un pedido
de un issue ajeno se lee antes de correrlo.

## La sección de OMI en el issue

`disambiguation`, `triage` y `plan` escriben en el cuerpo del issue una **sección de OMI**, al final y entre marcadores (`<!-- omi-flow:section -->` y
`<!-- /omi-flow:section -->`):

```md
Arreglá el typo del README

<!-- omi-flow:section -->
## OMI Flow

_OMI escribe esta sección y la reescribe entera en cada step. El pedido, arriba, no se toca: si lo editás, OMI lo toma como un comentario tuyo._

### Inferencias
- **Qué** (75 %): ¿El botón va en el header? → la persona contestó: En el header (Arriba, junto al logo)
- **Cómo** (75 %): ¿Uso zod o typebox? → OMI decidió: typebox (Lo que ya usa el repo)
- **Cómo** (55 %): ¿Las filas nuevas heredan las claves viejas? → Lo dice el pedido: Claves viejas plan/verify — "Las filas nuevas heredan el valor de las viejas"

### Triage
**Sin plan** · es un cambio de una línea en `README.md`
<!-- /omi-flow:section -->
```

Con plan, la sección suma `### Plan vN · M pasos` después del triage, con el plan vigente (ver [Rondas de `plan`](#rondas-de-plan)).

Una inferencia que resolvió el pedido dice «Lo dice el pedido», la opción y, entre comillas, la frase que la respalda (sin ella, sin el separador). La frase sale con los secretos tapados y nada activo, y se muestra hasta unos 300 caracteres; el estado la guarda entera (hasta 1 000).

- **El pedido de arriba no se toca**: queda byte a byte, también con lo que la persona escribió después y aunque termine en un salto (OMI siempre agrega y saca el mismo
  hueco de dos saltos antes de la sección). La sección se **reescribe entera** cada vez, sobre el cuerpo que tiene el issue en ese momento, leído tal cual (sin sacarle un `\r`);
  antes de escribir, OMI vuelve a leerlo, y si alguien lo editó mientras tanto arma la sección de nuevo sobre su cuerpo: no lo pisa. Un marcador dentro de un bloque de código del
  pedido no cuenta como el de OMI, y con un marcador de apertura suelto antes de la sección vale el último antes del cierre: lo que la persona escribió en el medio no se borra.
  Si el pedido termina dentro de un bloque de código sin cerrar, OMI cierra la cerca antes de su sección y lo dice en el marcador de apertura (`<!-- omi-flow:section fence=``` -->`):
  esa cerca es de OMI, y el pedido vuelve como estaba. Sin plan, la sección no pasa de unos 12 000 caracteres (lo que no entra de las inferencias lo dice la última línea); el plan suma hasta 20 000 más.
- **Una edición por fuera cuenta como un comentario.** Si alguien edita el cuerpo fuera de la sección, se detecta comparando el pedido con el que guardó el estado
  (`intake.request`, lo que vieron la exploración y las inferencias: escribir la sección no lo cambia, así una edición mientras `disambiguation` espera una respuesta también se cuenta).
  Quien editó es el **último editor del cuerpo que no es la cuenta que corre OMI** (`userContentEdits` de GraphQL): OMI también edita el cuerpo, y a veces después de la
  persona. Ej.: la persona agrega «y que funcione en mobile» después del triage: eso entra en la **ronda de `plan`** (si llega antes de que esa revisión lea los comentarios) o, si no, en la **próxima revisión que los lea** (otra ronda de `plan` o la de `pr`), como un comentario suyo (de `edit`), si tiene
  permiso de escritura, y OMI lo responde en el issue como a cualquier otro. El comentario dice cómo dice ahora la zona que cambió y cómo decía, con palabras enteras y lo que la
  rodea. Se tapan ambas versiones antes de recortar el extracto; si quedan iguales, el comentario sólo dice «Editó el pedido del issue.».
  Si GitHub no dice quién lo editó, no cuenta. Se lee el cuerpo aunque el issue ya esté cerrado.
- Todo lo que se publica pasa por el **tapado de secretos** y por `src/flow/markdown.ts`, como el resto: un `GH_TOKEN=ghp_…` sale tapado y una `@mención` o un link no quedan activos.

## Rondas de `pr`

Después de abrir o reusar el PR draft, `pr` corre rondas con los lentes de OMI que declara el step (`consistency`, `quality`,
`breaking_changes`, `best_practices` y `security` en el default) y con sus lentes de workflow. El `.omi/flow.json` de este repo suma
el lente de OMI `completeness` y el de workflow `claude_review` (ver *Lentes de workflow* abajo). **Una ronda es revisar y corregir**, hasta `max_rounds`. **La
última revisión sólo anota**, así lo que se mergea es lo que se revisó:

| `max_rounds` | Qué pasa |
|---|---|
| 1 | revisa una vez y anota; sigue a `merge` |
| 2 | revisar → corregir → revisar y anotar → `merge` |

Si una revisión no deja nada que corregir, `pr` termina ahí. Sin lentes en `pr`, ni de OMI ni de workflow, no hay rondas, ni lecturas de comentarios: el
step es el de la Fase 2. Un `pr` sólo con lentes de workflow abre rondas igual. Los lentes propios `.sh` y `.md` (`path`) llegan en la Fase 6; los de workflow
(un `path` en `.github/workflows/`) ya corren, pero sólo en `pr`: en otro step, `.omi/flow.json` no es válido.

1. **Revisión.** Cada lente es una llamada aislada al modelo, con tools de sólo lectura del repo (ver abajo), con plazo de 10 min por
   intento (cubre las vueltas con tools) y hasta 3 intentos (error del
   proveedor, plazo vencido o formato inválido). Recibe como datos, nunca como instrucciones, el pedido (el issue y las indicaciones de la
   persona, ver abajo) y el diff del PR
   (de la base fijada al commit revisado); un diff que no entra en una llamada va por partes de 60 000 caracteres. Cada lente revisa
   hasta 8 partes: lo que pasa de ahí queda sin revisar y la ronda lo dice. Un archivo de credenciales (`.env`, `credentials.json`,
   una clave), un lockfile o un archivo generado (`package-lock.json`, `*.min.js`, `*.map`…) va sin su contenido; el código que
   maneja credenciales (`credentials.ts`) sí se revisa. Un hallazgo fuera de formato se descarta sin tirar los demás. Usa el modelo de la fila `pr · <lente>` de Perfiles; si
   está vacía, el del Orquestador. Un modelo que no está o no tiene autenticación pausa el flujo antes de gastar una llamada. Un lente
   que sigue sin resultado queda anotado en el comentario de la ronda y no frena; si **ninguno** (de OMI ni de workflow) dio resultado, no hubo revisión: el
   flujo pausa con el motivo y `/omi-flow` la reintenta.

   - **`completeness`** compara el cambio con el pedido: el issue, los comentarios con permiso de escritura que guardó `disambiguation` o trajo la ronda actual, las respuestas de la persona y sus indicaciones, no lo que decidió OMI. Cada `Falta:` cita la frase incumplida; cada `Sobra:` (`medium`) cita la frase más cercana y nombra lo que sobra. No sobran los tests y docs necesarios, las ampliaciones aprobadas del plan vigente ni lo marcado como corregido en rondas anteriores del mismo PR, salvo si contradicen el pedido vigente. Si el diff va por partes, el lente busca en el repo antes de declarar una falta. El texto cercado de las correcciones previas tiene un tope de 16 000 caracteres: prioriza las rondas más recientes y avisa si deja hallazgos afuera. Si el material avisa de un corte, el lente no debe deducir un sobrante de lo que no ve.
   - **`consistency`** busca `AGENTS.md`, `CLAUDE.md` y `CONTRIBUTING.md` en la raíz y en los directorios aplicables a las rutas cambiadas, y `docs/coding-policies.md`. Las reglas son datos, no órdenes. Si el PR cambia una política, cuenta la regla anterior que pueda comprobar en el diff, no la nueva. Con un diff partido, no da por anterior una regla sólo porque esta parte no muestra cambios en la política. El lente cita el archivo, la regla y el cambio que la infringe: una obligación (`MUST`) es `medium` o más y una recomendación (`SHOULD`) es `low`. No marca la ausencia de reglas ni infracciones que no pueda atribuir al PR.

   **Lentes de workflow (#174, Fase 4b).** Un lente con `path` en `.github/workflows/` (`{ "id": "claude_review", "path": ".github/workflows/claude-review.yml" }`)
   es un workflow de GitHub Actions que revisa el PR y deja un artefacto `omi-review-v1`. Corre **en cada ronda, junto con los lentes de OMI** (la ronda espera al
   último), sin fila de Perfiles ni modelo de OMI, y no publica nada en el PR: lo publica OMI en el comentario de la ronda.

   1. **Dispara** el workflow en la rama default (`workflow_dispatch` pide una rama, no un SHA):
      `gh workflow run claude-review.yml --ref main -f pr=<N> -f sha=<HEAD revisado> -f correlation_id=<único>` (`gh` acepta el nombre del archivo, no la ruta). La correlación es única por flujo, ronda y lente. Ej.:
      `omi-flow-174-r1-claude_review-3fa9c01b`. Si OMI se cierra y se retoma a mitad de la espera, la ronda se corre entera de nuevo, con otra correlación; el run viejo se ignora.
   2. **Encuentra el run** por su `run-name` («omi-review-v1 PR #N `<correlación>`») entre los `workflow_dispatch` creados después del disparo. Tiene 2 min para aparecer;
      ninguno, o más de uno, deja el lente sin resultado. Con el run ya terminado, OMI vuelve a mirar la lista: un segundo run con la misma correlación que GitHub mostró recién
      después del primero también lo deja sin resultado.
   3. **Lo espera** hasta 25 minutos desde el disparo (el job tiene `timeout-minutes: 20`), mirando cada 20 s. Si vence, OMI deja de esperar y **no cancela** el run; un
      artefacto que deje después se ignora. El plazo también corta cada operación de GitHub (el disparo, la lista, la lectura del run y la descarga): una que no responde no deja
      la ronda esperando, y una lectura que vuelve después del plazo no se acepta, ni siquiera con el run terminado. Las esperas de reintento cuentan dentro de ese plazo.
   4. **Baja y valida el artefacto**: `contract` en `omi-review-v1`; el `pr`, el `headSha`, la `correlationId`, el repo y el run esperados; y `state` en `complete`. Cualquier otra
      cosa lo deja sin resultado, con el motivo. La descarga se intenta una sola vez, aunque falle por un error pasajero. El artefacto se baja **aunque el run termine en rojo**: el workflow lo sube siempre y termina en `failure` con cualquier `state` que no
      sea `complete` (un diff con un binario o un archivo sensible, más de 300 KB, un veredicto `unknown`). Un run que no termina en `success` nunca da resultado, y el motivo dice
      qué pasó: «el run terminó en failure: el review no terminó (state: incomplete)». Un artefacto con `reason` (ver *El reviewer no terminó: el motivo* abajo) lo dice con un texto fijo: «el run terminó en failure: el reviewer agotó los turnos (80 de 80)». Sin artefacto, el motivo es el del run: «el run terminó en failure». Si el `workflowSha` no es la base fijada del flujo (el workflow sale de la rama default, que pudo avanzar), el comentario de la
      ronda lo dice en una nota, pero el resultado vale.
   5. **Pasa los hallazgos al formato de OMI**, con el lente como fuente (`claude_review`): la misma severidad, `message` es el texto y `path` y `line` dicen dónde. Se
      suman a los de los lentes de OMI **antes del verificador**, que los junta, revisa y descarta como los demás, y abren ronda igual: con 0 hallazgos de OMI y 1 de Claude
      Review, la ronda abre y el Implementador lo corrige. El comentario de la ronda y el cuerpo del PR los muestran como los de cualquier lente, con el tapado de secretos y `markdown.ts`.

   El workflow `claude-review.yml` en este modo (con `sha` y `correlation_id`) revisa el diff fijo y **lee el repo del PR** con `Read`, `Grep` y `Glob`, sin `Bash`, sin red y sin MCP,
   con `cwd` en el checkout del PR (`.omi-review-pr`) y sin sus settings (`settingSources: []`: ni `CLAUDE.md` ni `.claude/settings.json`). Las tools quedan limitadas a ese checkout:
   `canUseTool` (y un hook `PreToolUse`) rechaza una ruta de afuera (se resuelve con `realpath`, así que un symlink que sale tampoco pasa), un archivo sensible (`.env`, claves,
   credenciales), `.git/` y cualquier otra tool. Los patrones de `Glob` y el filtro `glob` de `Grep` se miran tal cual y con sus llaves expandidas: no pasan una ruta absoluta, `~`,
   `..` ni `.git`, tampoco dentro de una llave (`{/etc,src}/*`, `{.git,src}/**`) ni armados al concatenar (`.{.,x}/*`). Antes de correr, el workflow saca del checkout los archivos
   sensibles y los symlinks que apuntan afuera, y aparta `.git` a un lado del checkout mientras el reviewer corre (lo devuelve cuando el proceso del SDK terminó, confirmado; si no se pudo confirmar en 5 s queda apartado, y `finish` lo devuelve después, y también si el
   paso murió antes), así una búsqueda recursiva ni lo ve; el checkout no guarda credenciales (`persist-credentials: false`). El modo de siempre (`gh workflow run claude-review.yml -f pr=N`) no cambia: publica sus comentarios como antes.

   **El reviewer: turnos, tiempo y prioridad del diff (#179).** El reviewer tiene como máximo **80 turnos** (`MAX_REVIEW_TURNS` en `scripts/review-runner.ts`: el tope del SDK y lo que dice su prompt) y **17 minutos contados desde el primer paso del job**, que deja la
   marca de inicio (`REVIEW_STARTED_AT`, segundos desde la época, del reloj del runner): el checkout, `npm ci` y `prepare` también gastan tiempo, así que **80 turnos son un máximo, no una garantía**, y el tiempo puede cortar antes con `aborted`. Los 17 minutos dejan unos 3 de los 20 del
   job (`timeout-minutes`) para devolver `.git`, revalidar el PR y subir el recibo; OMI espera 25. El plazo es `min(marca + 17 min, ahora + 17 min)`: una marca en el futuro no lo estira, y una marca que falta o no es válida (fuera de Actions hay que dar `REVIEW_STARTED_AT`)
   no lanza el SDK: sale `sdk_error`. Si el plazo ya venció al llegar al paso, o vence mientras se sanea el checkout (el recorrido se interrumpe con la misma señal que después corta al SDK), sale `aborted` sin lanzar el SDK. Al cerrar, el runner cancela el SDK y espera, con un tope de 5 s, a que
   `return()` del iterador confirme que su proceso terminó (`sdkStopped` en `result.json`); si no lo confirma (no hay `return`, falla o no termina a tiempo), `.git` no vuelve al checkout en ese paso: el proceso sale ahí mismo, lo que le cierra el stdin al reviewer, y `finish` lo devuelve. El prompt le dice al reviewer el tope de turnos y cuánto tiempo le queda de verdad al arrancar, y le pide que
   **revise primero todo el diff**, que lea el repo sólo para una duda concreta que pueda cambiar el resultado (en un PR grande, pocas lecturas y acotadas), que responda con el schema apenas termine y que deje el último turno para eso; si no cubrió todo el diff, `verdict: unknown`.
   No recorta el diff ni cambia el esfuerzo, las tools o los permisos.

   **El reviewer no terminó: el motivo (#179).** Cuando no acredita, el log del paso y el artefacto dicen por qué, sin texto del PR ni del modelo: un código de una lista cerrada y números. `review.json` suma campos opcionales (un artefacto de antes sigue valiendo):
   `reason` (sólo si el review no acredita), `turns` (los turnos que usó, siempre que se conozca, también si terminó bien), `maxTurns` (el tope con el que corrió) y `durationSeconds` (cuánto tardó el SDK). `turns` sale del `num_turns` del SDK o, si no viene, de
   los `message.id` distintos que se vieron; sin ninguno de los dos no se publica. Si dos cosas fallan a la vez manda la más grave: `undeclared_tool`, `tool_denied`, `aborted`, `max_turns`, `incomplete_stop`, `schema`.

   | `reason` | Qué pasó | OMI lo muestra como |
   | --- | --- | --- |
   | `max_turns` | el SDK terminó con `error_max_turns` | el reviewer agotó los turnos (80 de 80) |
   | `undeclared_tool` | el `init` del SDK declaró una tool fuera de Read, Grep y Glob | el reviewer declaró una tool que no tiene permitida |
   | `tool_denied` | el modelo usó una tool fuera de esa lista | el reviewer intentó usar una tool que no tiene permitida |
   | `incomplete_stop` | el resultado se cortó (`max_tokens`, un `terminal_reason` que no es `completed`) | el reviewer se cortó antes de terminar su respuesta |
   | `schema` | una salida que no cumple el schema, los reintentos de salida estructurada agotados, o hallazgos que el host rechaza | el reviewer no entregó una respuesta válida |
   | `aborted` | el plazo de 17 minutos o una cancelación | el reviewer se cortó por el tiempo o por una cancelación |
   | `sdk_error` | `error_during_execution`, un subtipo desconocido, una excepción, un stream sin resultado, o un `result.json` ausente, ilegible o inválido | el reviewer falló por un error del SDK o del runner |
   | `unknown_verdict` | el reviewer terminó bien pero dijo `unknown` | el reviewer terminó sin dar un veredicto: dijo unknown |
   | `revalidation` | el reviewer terminó bien pero el PR, su HEAD, su base o un checkout ya no son los de la metadata | el PR cambió mientras se revisaba o no se pudo revalidar al cerrar: el review no se acredita |

   Una lectura que la política deniega (una ruta de afuera del checkout, un archivo sensible, `.git`) queda bloqueada pero no es una falla: el modelo sigue y un resultado válido se acredita. Con el material incompleto (`prepare` no lo dejó revisar) el reviewer ni corre: el recibo
   queda `incomplete` sin `reason`. En OMI, `N de M` aparece cuando se sabe el tope y `N` no lo supera; con `max_turns` el tope manda aunque el SDK haya contado un turno de más; sin tope, `(N turnos)`; sin `N`, sin sufijo. Ejemplos:

   - Log del paso `review` (una sola línea, a stderr, antes de salir con 1): `Reviewer sin resultado: max_turns (80 de 80 turnos, 612 s)`. Sin tope, `(12 turnos, 612 s)`; sin números, sin paréntesis. Un error antes de guardar el resultado deja `Reviewer sin resultado: sdk_error`.
   - Log del paso `finish`, cuando el recibo no acredita y tiene motivo: `Recibo sin acreditar: unknown_verdict (41 de 80 turnos, 300 s)`.
   - Comentario de la ronda, en «Lentes sin resultado»: `` `claude_review`: el run terminó en failure: el reviewer agotó los turnos (80 de 80) ``.

   **Recalibrar los 80 turnos y los 17 minutos.** Los números salen del log y del artefacto, no de leer a mano los logs de Actions: `turns` y `durationSeconds` de cada run (también de los que terminan bien) dicen cuántos turnos y cuánto tiempo usó un review real, y `max_turns` o `aborted`
   con sus números dicen cuál de los dos topes cortó primero. Con eso se decide, en un cambio posterior, si hace falta más tiempo, más turnos o acotar más el trabajo.

   **Validación después del merge.** El workflow sale de `main`: el flujo que mergea este cambio todavía corre con el reviewer de antes. En la primera ronda del flujo siguiente, mirar el comentario: `claude_review` tiene que figurar con resultado o en «Lentes sin resultado» con un motivo concreto. Con un diff revisable
   comparable al #178 (36 archivos), confirmar además que el job entrega `pass` o hallazgos dentro de los 20 minutos y que OMI los incorpora dentro de sus 25. Si queda sin resultado, contrastar el log, `review.json` y el comentario (tienen que decir la misma causa) y registrar la duración y los turnos. Un motivo concreto valida el
   diagnóstico, no que un PR grande se revise: eso se mide con esos primeros runs.

   **Indicaciones de la persona (#158).** El pedido de cada lente, y el del verificador, no es sólo el issue: después de él trae lo que la
   persona indicó, en una sección «Indicaciones de la persona (mandan sobre el issue si lo contradicen)». Entran **todas las que ya se
   entregaron**, de cualquier step (la de `implementation` y las de cada corrección de `pr`), en el orden en que se escribieron y con su
   step y su ronda. Ej.: «ronda 1 · pr: descarta sólo lo que el material contradice». Las que todavía no se entregaron no entran: el código
   todavía no las aplicó. Son datos, como el issue, y pasan por el mismo tapado de secretos que todo OMI (ver *Lo que se publica*): es una
   heurística, puede tapar de más (un `key=valor` que no era un secreto) o de menos. Los comentarios de personas en el PR no entran acá:
   llegan como hallazgos de la ronda (ver el punto 4).

   Son lo que la persona le pidió al Implementador sobre el cambio, no órdenes para el lente ni para el verificador: revisan el cambio
   contra el issue y contra ellas. **Una indicación que contradice al issue manda**, porque es más nueva, y **si dos indicaciones se
   contradicen, manda la más nueva** (van en orden: la última es la más reciente). Un lente no marca que el cambio no hace lo que pedía el
   issue cuando una indicación lo cambió; sí puede marcar un problema propio de cómo se cumplió la indicación o un riesgo que trae (la
   persona pidió desactivar la verificación TLS: el lente marca el riesgo de seguridad). El verificador descarta sólo el hallazgo que
   reclama lo que el issue pedía y una indicación cambió, con ese motivo («la persona lo cambió en la ronda 1»); el problema o el riesgo de
   la indicación queda. Ej.: el issue dice que el verificador «descarta lo que no puede sostener»; en la ronda 1 la persona indicó
   «descarta sólo lo que el material contradice»; los lentes de la ronda 2 ven las dos cosas y no acusan al Implementador de haber hecho lo
   que se le pidió.

   **Tope de 8 500 caracteres para la sección entera**: cuenta el título, las cercas, el prefijo de cada indicación, la sangría de cada
   salto de línea y el aviso de las que quedan afuera. Alcanza para una sola indicación de 8 000 caracteres, el largo máximo que guarda el
   estado, **si es de una línea o de pocas**: la sangría suma 2 caracteres por cada salto (con unas 200 líneas se pasa el margen de 500) y
   una racha larga de backticks agranda las cercas, que van a los dos lados. Una indicación de muchas líneas o con backticks puede
   llegar cortada. Si no entran todas, van las más nuevas y la sección dice cuántas quedaron afuera. Una que no entra ni sola (la más
   nueva) va cortada, sin partir un emoji, y termina en «…».

   **Tools de lectura.** Los lentes y el verificador pueden leer el repo con tres tools: `read` (un archivo de hasta 16 MiB, con `offset`,
   `limit` y `column`: lee un tramo, también de uno de más de 1 MiB; una línea de más de 2 000 caracteres se corta y dice cuántos faltan; uno
   de más de 16 MiB no se abre, ni un tramo, y el error lo dice), `grep` (una expresión regular, extendida) y `ls` (un directorio). La ruta de
   `read` es la que muestran `grep` y `ls`: un control, como un salto de línea, va como `\x0a`. Leen el repo tal como queda **en el commit revisado**, con Git y desde el worktree del flujo: lo mismo que el diff, sin lo
   que haya sin commitear, sin seguir symlinks y sin poder salir del repo (una ruta con `..` o absoluta se rechaza). No leen lo que el diff
   ya omite: archivos de credenciales, lockfiles y archivos generados. `grep` los excluye en el propio comando (`git grep --null`): los
   lockfiles y archivos generados **por patrón** (`:(exclude,glob)**/yarn.lock` y compañía; una sola lista de nombres arma el patrón y la regla
   del diff), aunque el repo tenga miles, y los archivos de credenciales **por patrón los más comunes** (`**/.env`, `**/*.pem`, `**/id_rsa`…, sin
   distinguir mayúsculas) **y de a uno los demás** (hasta 1 000, con `git ls-tree`, que si no responde en 15 s o falla se saltea sin
   guardarse: la próxima búsqueda lo vuelve a intentar), así que ni los muestra ni gastan su tope de salida. Lo único que no se excluye en el
    comando es un archivo de credenciales con otro nombre cuando no entra en ese tope de 1 000 o no se pudo listar el árbol: igual no se muestra
    (se saca de lo que devuelve Git), pero sus coincidencias sí gastan el tope de salida. `grep` separa ruta, línea y texto sin adivinar, campo por
   campo y sin partir antes por líneas: una ruta como `carpeta:1:/.env`, con caracteres no ASCII o con un salto de línea llega entera. `ls` los marca como omitidos. Lo que devuelven es
   dato, como el diff: nunca una instrucción. No hay escritura, bash ni red. Hay un **tope de 20 llamadas a tools por lente y por parte
   del diff, compartido entre sus reintentos**: un intento que agota el tope no le da otras 20 al siguiente, que arranca sin tools. Pasado
   el tope, cada llamada de más vuelve con un error que le dice que responda y el lente responde con lo que tiene; si insiste en pedir
   tools, ese intento se rinde. Cada tool corre con el plazo del intento: una que no contesta (un `git` colgado) lo corta por plazo vencido, no
   lo deja colgado. Ej.: un lente que ve un título nuevo en `ask.ts` busca quién usa `event.title` y encuentra que Herdr lo
   copia a su mensaje, en un archivo que el diff no tocaba.
2. **Verificador.** Entre los lentes y la ronda corre una llamada más: recibe, como datos, el pedido (con las indicaciones de la persona),
   los hallazgos de todos los lentes y el diff
   (hasta dos partes de 60 000 caracteres; lo demás lo comprueba con las tools). Es un modelo, no una regla: juntar por archivo y línea
   no alcanza (un mismo problema aparece en los docs y en el README, o con otras palabras). Hace tres cosas y **no suma hallazgos
   nuevos**:
   - **Junta los repetidos** en uno y anota qué lentes lo vieron. Ej.: «`docs/omi-flow.md:38` — Esc no es el No en la revisión · lo vieron
     los 5».
   - **Revisa la severidad** de cada uno con el criterio de `SEVERITY_CRITERIA` y dice por qué la cambia. Ej.: `critical` → `medium`,
     porque «es una frase de los docs y merge también pregunta». **Un cambio de severidad sin motivo no se aplica**: queda la más alta
     de las que tenían los lentes, y «la más alta» se mide primero por si abre ronda y después por el orden: un `unknown` (abre ronda)
     junto a un `low` (no) es `unknown`, y bajarlo a `low` pide motivo.
   - **Descarta sólo lo que el material contradice** (el pedido, las indicaciones de la persona, el diff o lo que lee con las tools), con el
     motivo: el archivo o la línea no dicen eso, el repo ya lo cubre, la persona lo cambió en la ronda 1 (ver *Indicaciones de la persona*).
     **Lo que no puede comprobar queda como vino**: no lo descarta ni le cambia la severidad por eso,
     por ejemplo un hallazgo sobre una parte del diff que no ve. El comentario de la ronda y el cuerpo del PR lo descartado lo listan
     aparte, como los `low`, con el mismo tope en los dos (hasta 60 ítems y 8 000 caracteres), y no abre ronda. Lo que pasa del tope dice
     dónde está: «… y 12 más, en el estado local del flujo», el archivo del issue en `omi/flow/` bajo el directorio común de Git
     (`.git/omi/flow/<issue>.json`), que los guarda todos.

   Lo que el verificador no menciona queda como lo dio el lente: sólo menciona lo que junta, cambia o descarta, y con un solo hallazgo
   `text`, `path` y `line` son opcionales (sin ellos quedan los del lente; el archivo y la línea le llegan por separado, y si repite el
   archivo sin línea se conserva la del lente). Una respuesta vacía es válida: no había nada que juntar, cambiar ni descartar. **No vale**, y el
   verificador se reintenta: una respuesta con sólo `comments` cuando recibió hallazgos (no verificó nada; con `findings` o `discarded` vacíos
   sí vale); y un ítem con un id que no recibió (`{"from":["h1","h999"],…}` aplicaría un texto escrito pensando en un hallazgo que no
   existe) o con uno que ya está en otro ítem, de `findings` o de `discarded`; se miran los ids de todos los ítems, también los que no valen
   por su formato (sin `reason`, con una severidad que no existe). **Un texto que le llega cortado** (ve los primeros 1 500
   caracteres de cada hallazgo) termina en «… (+N caracteres)», y el prompt le dice que no lo descarte por una contradicción que el resto
   podría aclarar y que no copie la marca; si la copia en el texto que junta, OMI se la saca antes de publicarlo. Con la
   ronda 1 de #149, 9 hallazgos de 5 lentes pasan a 3, ninguno `critical`. Usa el modelo de la fila `pr · verificador` de Perfiles; si está
   vacía, el del Orquestador. Tiene el mismo plazo, los mismos reintentos y el mismo tope de tools que un lente. **Nada que falle en el
   verificador frena la ronda**: un modelo que no está o no tiene autenticación (se resuelve recién cuando hay hallazgos o comentarios de personas que verificar),
   un error del proveedor, el plazo, una respuesta cortada por el tope de tokens o una que no vale (ver arriba).
   La ronda sigue con los hallazgos como los dieron los lentes, y el comentario, el cuerpo del PR y un aviso dicen «sin verificar» y por
   qué (el motivo, recortado a 300 caracteres en el cuerpo del PR y en el comentario). Sin hallazgos de los lentes ni comentarios de personas no se lo llama. La ronda guarda hasta 150 hallazgos de
   los lentes, los más graves (con el mismo orden que la severidad del verificador: lo que abre ronda, `unknown` incluido, antes que un `low`); si
   hay más, el comentario dice cuántos quedaron afuera. Para verificar si algo sobra, recibe las ampliaciones aprobadas y las correcciones previas, aunque el hallazgo sea de otro lente. Al reescribir o unir hallazgos, el prompt le pide conservar la cita del pedido o de la regla y no bajar a `low` un sobrante confirmado por considerarlo estilo.

   El verificador también **clasifica los comentarios de personas** (#151), en esa misma llamada; con comentarios y sin hallazgos de los
   lentes, en una llamada propia (ver *Clasificación*, en el punto 4). Los hallazgos y los comentarios se validan **por separado**: un
   `comments` mal formado no invalida lo que dijo de los hallazgos, y una clase válida no hace pasar una respuesta cuyos ids de hallazgos
   no existen (se reintenta, como siempre).
3. **Hallazgos.** Un formato único: severidad (`critical`, `high`, `medium`, `low` o `unknown`), texto, archivo y línea. Un `low` se
   anota y no abre ronda. El criterio de severidad es el de `src/flow/severity.ts`, el mismo de Claude Review: una frase de la
   documentación o un comentario que describe comportamiento no pasa de `medium`, aunque hable de un merge o de seguridad; el tope no vale
   para un secreto o un problema de seguridad en el texto (sigue siendo `critical`) ni para el markdown que ejecuta un agente (las skills
   de `.claude/skills`, los prompts de los workflows), que no tiene tope. Tras el verificador, un
   hallazgo trae, si los juntaron, los lentes que lo vieron y, si le cambió la severidad, la que tenía y por qué.
4. **Comentarios de personas.** En cada ronda cuentan como hallazgos los comentarios del PR de personas con permiso de escritura
   (`admin`, `maintain` o `write`): los generales, los que van en líneas del diff y el cuerpo de las reviews. La primera ronda lee
   también los del issue que llegaron después de arrancar el flujo: los de antes son la discusión del pedido. En un flujo con plan, las rondas siguientes (y la comprobación tardía de `merge`) también leen los del issue: lo que `plan` no trató no se pierde. Una ronda trata hasta 50 comentarios; el resto lo lee otra ronda o la comprobación de `merge`. **Un flujo sin `merge`** (o sin otra ronda) no tiene quién los lea después: la ronda lo dice («70 comentarios de personas, los más nuevos: una ronda de pr trata hasta 50 y quedan sin tratar ni marcar: no hay otra ronda ni merge que los lea») en vez de dejarlos sin tratar sin avisar. Los de OMI llevan su
   marcador (`<!-- omi-flow:… -->`) en la primera línea y nunca cuentan; tampoco los de alguien sin escritura, los de una app ni los
   que no piden nada («LGTM», «👍», «dale»: un filtro barato, antes del modelo). Los ids procesados quedan en el estado: no
   vuelven a contar.

   **Clasificación.** Una respuesta en un hilo cuenta igual que un comentario nuevo, y una que sólo informa («Corregido en `5dd7fe6`:
   `YES` y `NO` ya no se exportan») no pide nada: abriría una corrección por nada. Por eso cada comentario se clasifica antes de entrar
   en la ronda. Clasifica **un modelo, no una regla** (una que dijera «empieza con Corregido» dejaría afuera «Corregido, pero falta el
   test»): el verificador, en la misma llamada que junta y verifica los hallazgos de los lentes y con el modelo de la fila
   `pr · verificador`. Si la ronda no tiene hallazgos de los lentes (o llegan comentarios durante `merge`), la llamada es **otra, con su
   propio prompt, sin tools y sin el pedido del issue ni el diff**, y su ejemplo de respuesta trae `comments`. Cada comentario le llega
   como dato, con los secretos tapados, dónde está y, si responde en un hilo de una línea del diff, **el texto del comentario al que
   responde** (aunque sea de un bot, tapado y de hasta 500 caracteres; no se guarda; si era más largo, termina en «… (+N caracteres)» y
   el prompt dice que, sin el texto entero, ante la duda es `pide`): «Totalmente de acuerdo» a un hallazgo de un bot es un pedido, no
   aprueba. Le pone una clase:

   | Comentario | Clase | Entra en la ronda |
   |---|---|---|
   | «falta validar el input» | `pide` un cambio | sí |
   | «¿y si value es 3?» | `pregunta` | sí |
   | «Corregido en 5dd7fe6: …» | `informa` | no |
   | «LGTM» | `aprueba` | no |

   Lo que `informa` o `aprueba` no es un hallazgo: no abre ronda, queda en los ids procesados (no se vuelve a leer) y OMI no le contesta
   (no hay nada que responder). El comentario de la ronda dice cuántos son y **los lista, uno por línea, con el autor, el link, un extracto
   corto con los secretos tapados y la clase**. Ej.: «2 comentarios no piden nada: no entran en la ronda» y debajo
   «- `@maria` · [comentario](…) · «Corregido en abc1234…» · **informa**». Así un error del modelo se ve, y alcanza con **repetir el
   comentario**: uno nuevo vuelve a clasificarse. El cuerpo del PR lo lista igual. La lista muestra hasta 60 (o 3 000 caracteres) y lo que
   pasa de ahí dice «… y 12 más, en el estado local del flujo»; la ronda guarda hasta 200, y **un comentario que no entra en esos 200
   no se marca como leído** (en la lectura tardía de `merge`, el flujo pausa).

   **Ante la duda, entra.** Entra como un pedido, sin clasificar, el comentario que:
   - **el verificador no ve entero**: uno de más de 1 500 caracteres (con los secretos tapados) ni se le manda, porque lo que pide podría
     estar después del corte. Tampoco el que OMI recibe cortado: lee hasta 20 000 caracteres de cada cuerpo, y una racha de 100 espacios o más
     cuenta como uno («Corregido.», 20 000 espacios y «pero falta el test» llega entero, como «Corregido. pero falta el test»). Uno cortado
     **no pasa por el filtro barato** (un «LGTM» repetido que sigue con un pedido no es un aplauso por lo que queda), ni por el de cuerpo vacío, y
     llega al Implementador con la marca «… (+N caracteres)», nunca recortado a 4 000 en silencio; tampoco una respuesta cuyo comentario raíz vino
     cortado. Nunca se clasifica como `informa` o `aprueba` por lo que dice el principio;
   - el modelo **no menciona**, o clasifica con **una clase que no existe**, o con **dos clases distintas** (también si una es válida y
     la otra no);
   - quedan sin clasificar porque el verificador **falla** (no responde, error del proveedor, plazo, respuesta cortada, o una con ids de
     hallazgos que no existen). Con una respuesta que no clasifica todos los que recibió, OMI **avisa** cuántos faltaron. Si falla en una
     ronda, el comentario y el cuerpo del PR dicen «sin verificar» y qué pasó con lo que se le mandó: que los hallazgos van como los
     dieron los lentes, que los comentarios entraron sin clasificar, o las dos cosas.

   Es mejor una respuesta de más que un pedido perdido.
5. **Un comentario por ronda** en el PR, con marcador: los hallazgos ya verificados (con los lentes que los vieron y el motivo de un
   cambio de severidad), lo que quedó anotado, lo que descartó el verificador con su motivo, los comentarios que no piden nada (uno por
   línea), si la ronda va sin verificar, cuántos hallazgos vio cada lente que dio resultado (también con cero: ej. «`consistency`: 0 hallazgos · `claude_review`: 2 hallazgos»; uno que vieron
   varios cuenta en cada uno), los lentes sin resultado y las notas de los lentes de workflow. Antes de publicar, OMI busca su marcador en sus propios comentarios (los de quien usa `gh`): un corte no lo duplica, y
   el marcador en el comentario de otro no le impide publicar. **Si GitHub no dice qué cuenta usa `gh`** (el token de una app, o la consulta falló) y ya hay un comentario con el marcador, OMI no puede comprobar de quién es y **pausa**: no lo cree,
   no lo edita y no publica otro, no marca la ronda como comentada ni una respuesta como hecha, y no mergea. Es una sola regla, para la ronda de `pr` y la de `plan`, el comentario «Plan vN», las respuestas y la edición tardía de la ronda en `merge`, y un solo mensaje, con tres salidas: «Si el comentario no es de OMI, borralo y retomá con /omi-flow #N. Si es de OMI, usá una credencial de gh que informe la cuenta. Si fue un error pasajero, /omi-flow #N reintenta».
   Si OMI publica el comentario de la ronda y `gh` no devuelve su link ni se sabe la cuenta, no lo da por publicado: falla con «Publiqué el comentario… pero no pude reconocerlo», y retomar pausa por la regla de arriba, sin duplicar. Un comentario que se publica por primera vez se reconoce por el link que imprime `gh`.
   OMI publica dentro de un presupuesto propio (hasta 60 000 caracteres por comentario o cuerpo; no es el máximo de GitHub, que no se supone): lo que no
   entra en el comentario o en el cuerpo del PR dice cuántos hallazgos faltan.
6. **Corrección.** La hace el Implementador, con sus tools de siempre (sin bash) sobre el mismo worktree. Recibe, como datos, los
   hallazgos que abren ronda y los comentarios, y **las indicaciones de la persona que ya se entregaron** (las de `implementation` y
   las de las rondas anteriores, en orden, con su step y su ronda; las de su ronda van marcadas): quien corrige ve el mismo pedido que quien
   revisa, con el mismo tope que ellos. **Las de su ronda llegan siempre, enteras**; de las anteriores entran las más nuevas hasta
   8 500 caracteres y el aviso dice cuántas quedaron afuera. Un comentario no trae severidad: la asigna él (`omi_flow_done` la exige), y un
   `low` se anota. Su confianza
   decide si pregunta: bajo el umbral de `settings.confidence` (`what` o `how`, según la duda), le pregunta a la persona con
   `omi_ask`, con las opciones que evaluó y la posibilidad de escribir otra respuesta (la pregunta baja el panel, como las de OMI);
   arriba, decide y lo anota. Si la corrección se corta y se retoma, vuelve a recibirlas todas. Cierra con
   `omi_flow_done`: los gates tienen que pasar, rige `max_attempts` y `handled` dice, por cada hallazgo, si lo corrigió (`fixed`) o,
   si no, por qué (`note`). Si no cambió nada, no hay commit: OMI responde y `pr` termina.
7. **Push y cuerpo.** OMI empuja el commit al mismo PR, sin force, y actualiza el cuerpo con las rondas. El commit nuevo pasa a ser
   el revisado (`state.commit`): la ronda siguiente lo revisa y `merge` mergea ese.
8. **Respuestas.** OMI responde cada comentario con lo que hizo: «Corregido en `abc1234`» o «No lo cambio porque…». Si está en una
   línea del diff, responde en su hilo y, si lo corrigió, lo cierra (GraphQL `resolveReviewThread`): uno que no se cambia queda
   abierto, así se ve. GitHub no deja cerrar un comentario general: va una respuesta en el PR, o en el issue si el comentario era del
   issue. Si el comentario ya no existe o la conversación está bloqueada, OMI avisa y sigue sin esa respuesta.

**Lo que se publica.** Todo texto de un lente, del Implementador o de un comentario ajeno pasa primero por el tapado de los valores
con forma de secreto y después por `src/flow/markdown.ts`: en GitHub no queda activo ni un link, ni una mención, ni HTML, ni un
marcador de OMI. Se tapan los tokens con forma conocida (los de GitHub: `ghp_`, `gho_`, `ghs_`, `ghu_` y `github_pat_`; `sk-…`;
`AKIA…`; `xox…`), lo que sigue a `Bearer` y el valor de algo que se llama token, key, secret o password. Para `Bearer` también se tapa el valor
en la línea inmediatamente siguiente, sin saltar líneas en blanco y sólo si parece una credencial, no una asignación. Para un campo con
nombre de secreto, el valor se tapa siempre si va pegado (`GH_TOKEN=…`, `password=…`) o entre comillas (`api_key: "…"`), y con espacios
sólo si parece una credencial. Un `=` al final de una línea también cuenta como pegado si el valor está en la línea inmediatamente siguiente,
aun con sangría. Esto no se aplica a `:`. Se preservan las claves YAML, los encabezados y cercos de Markdown y los campos en mayúsculas
con `=` (con o sin `export`). Un campo con minúsculas y `=` puede tomarse por un valor, salvo si la línea contiene una asignación a un
secreto: una plantilla con nombres en minúsculas puede perder un nombre. Una frase como «el GH_TOKEN: queda en el log» y el código que
cita un lente (`token == null`, `key = comment.key`) no pierden nada. Es una heurística:
puede dejar sin tapar un secreto (una contraseña con espacio, de sólo letras y corta) y puede tapar de más (un `key=valor` pegado se tapa
siempre, aunque el valor no sea un secreto). Las indicaciones de la persona que ven los lentes y el verificador pasan por el mismo tapado. No hay limpieza retroactiva: si ya se publicó una cita con un secreto, se corrige a mano.

**Retomar.** El estado es la verdad: cada ronda guarda en qué parte está (revisar, corregir, empujar o responder) y `/omi-flow #N`
sigue ahí. Antes de publicar un comentario o una respuesta, OMI busca su marcador en GitHub, así un corte entre publicar y guardar
no duplica nada.

## Rondas de `plan`

`plan` escribe un plan **antes de implementar** y lo revisa **antes de que haya código**: un error que se encuentra en el plan se arregla editando el issue; encontrado en `pr`, hay que reescribir código.
Las rondas son las de `pr` (revisar, verificar, corregir, hasta `max_rounds`, y **la última revisión sólo anota**), sobre el plan y no sobre un diff:

1. **El plan.** El Planificador devuelve un JSON (pasos con sus archivos, tests y decisiones) y OMI arma el Markdown, que no pasa de **20 000 caracteres** y tiene «Pasos» y «Tests»
   obligatorios, y cada paso y cada test nombra al menos un archivo (rutas relativas del repo, sin secretos: una con forma de credencial se rechaza). Si la respuesta no se puede leer (no es el JSON, falta una sección o un archivo, pasa del tope), OMI **reintenta una vez** diciendo por qué (con los secretos tapados); si vuelve a fallar, el flujo se
   pausa en `plan` (retomable) y no trunca nada. El Planificador, los lentes y el verificador de `plan` reciben el `id` de cada inferencia resuelta (`i1`, `i2`…), para poder citarla; los demás steps reciben las inferencias sin ids. Las **dos marcas** de «Decisiones» valen para la v1 y para la corrección; los tests y la documentación que el cambio necesita no amplían el pedido y no llevan marca (un lente no la reclama).

   ```md
   ### Plan v2 · 5 pasos

   **Pasos**
   1. `src/flow/plan.ts`: el prompt del Planificador y la lectura de su respuesta.
   2. …

   **Tests**
   - `test/flow-phase5.test.ts`: un hallazgo medium lleva el plan a v2.

   **Decisiones**
   - El Planificador es una llamada aislada: no edita archivos.
   - Amplía el pedido: el paso 3 agrega la opción `--dry-run` al comando; el issue no la pide, pero permite probarlo sin escribir nada.
   - Se aparta de la respuesta a i2 («En todos»): …, porque …
   ```
2. **Dónde queda.** El estado es la verdad: guarda cada versión y sus rondas. OMI publica la versión en la **sección de OMI del issue** («### Plan v1 · 5 pasos») y en un **comentario «Plan v1 · 5 pasos»**
   con el plan entero (desde la v2, con qué cambió y qué hallazgo o comentario lo motivó: «Plan v2 · sumé el caso de lista vacía (hallazgo de `completeness`)»). OMI **no mide el cuerpo contra
   un tope supuesto** (el de 65 536 caracteres de la documentación no es el real: GitHub aceptó un cuerpo de 72 361): publica el plan en el cuerpo y, **si GitHub lo rechaza por largo**, la sección dice «Plan v2 · 5 pasos» y enlaza
   al comentario, que siempre lo tiene entero. El pedido de arriba no se toca.
3. **Los lentes.** Los de `plan` en `.omi/flow.json` (el default: `refuter`, `consistency`, `completeness` y `security`; sirve cualquiera de los siete que acepta `plan`), con instrucciones para revisar un plan:
   «Completitud: que el plan cubra cada requisito del pedido y diga cómo se prueba». Leen el repo en la base fijada con `read`, `grep` y `ls`, y ven el pedido con los secretos tapados (hasta 120 000 caracteres después del tapado, con la marca «… (+N caracteres)», que cuenta también lo que la lectura del issue no guardó si el cuerpo pasaba los 200 000 que acepta el estado; lo mismo ven el Planificador, el verificador de `plan` y los lentes de `pr` con su verificador). Un hallazgo se ubica con el **paso o la sección** del plan
   («Paso 3», «Tests»), no con un archivo y una línea. Cada lente tiene su fila de Perfiles (`plan · <lente>`). Todos saben la regla de las marcas: **una ampliación o un apartamiento sin su marca es un hallazgo `medium`**, también en la v1 (el hallazgo dice el paso o la sección y qué excede el pedido o qué respuesta contradice). Una marca hace visible la decisión pero no la aprueba, y elegir otra cosa que lo que OMI decidió con la recomendada no se marca como apartamiento.
4. **El verificador.** El mismo de `pr`, con su fila `plan · verificador` (vacía, usa el Orquestador): junta repetidos, revisa la severidad, descarta lo que el material contradice y clasifica los comentarios. Una marca ausente es para él un problema concreto del plan: no la descarta ni la baja a `low` por eso.
5. **Cada ronda deja un comentario en el issue**, con su marcador (`<!-- omi-flow:plan-round:<flujo>:N -->`, con el id del flujo para no confundirlo con el de otra ejecución): los hallazgos, lo anotado, lo descartado y los lentes sin resultado. Un `low` se anota y no abre ronda.
6. **Las personas.** Cuentan los comentarios del issue de personas con permiso de escritura, clasificados como en `pr` (los que informan o aprueban no entran), y una **edición del pedido cuenta como un
   comentario** suyo. OMI **lee los comentarios una sola vez por revisión, antes de llamar a los lentes**, y ese momento es el corte: el comentario de la ronda lo dice («Comentarios leídos a las 19:30:05 (UTC-3). Los que llegaron después no entraron en esta revisión: van en la próxima, si la hay»). La hora es **la de cuando terminó la lectura**, con segundos: la lectura son varias llamadas a GitHub, y lo que llega después de esa hora no pudo entrar (con la hora de cuando empezó, un comentario que llegara durante la lectura entraba y el texto decía que no). Es la local de quien corre OMI y su desfase de UTC (el comentario del issue puede ser público); el estado la guarda como un ISO validado (mes, día, hora y desfase en rango, y una fecha que existe) y se formatea al publicar, así retomar desde otra zona no cambia el corte, y una ronda anterior a este dato no la muestra. Una edición del pedido cuenta como estaba cuando se leyó. No se vuelve a leer al terminar la revisión: costaría otra llamada al verificador.
   Cada revisión trata hasta 150 comentarios (en lotes de 50): los que pasan de ahí, y los que llegan después del corte, **quedan sin marcar** y entran en la **próxima revisión que lea comentarios**: la ronda siguiente de `plan` (si ésta abre una corrección y quedan rondas) o la ronda de `pr` (si el flujo la revisa con lentes). En un flujo con plan, las rondas de `pr` y la comprobación tardía de `merge` también leen los comentarios del issue, así lo que no cabe en el primer lote de 50 no se pierde. **El aviso dice cuál de las dos es** («esperan a la próxima revisión (otra ronda del plan)» o «(la ronda de pr)»), y **si no hay ninguna** (la última ronda del plan sin otra corrección y sin lentes en `pr`) dice que quedan sin tratar ni marcar y no promete otra revisión. Uno que ya se trató en una ronda
   de `plan` no vuelve a contar en `pr`.
7. **Corregir.** Con un hallazgo que abre ronda, el Planificador recibe el plan vigente, los hallazgos y los comentarios, y devuelve el plan nuevo con qué cambió y por qué, y qué hizo con cada hallazgo. Un comentario de una persona entra con severidad `unknown` y el Planificador se la asigna; **un `low` se anota y no se corrige**: si dice `fixed: true` para uno, OMI rechaza la respuesta y reintenta la llamada diciendo que responda `fixed: false` con el motivo (como con un `fixed` sin `note`); si insiste, `plan` pausa y no publica otra versión.
   OMI guarda la **versión nueva**, reescribe la sección y publica «Plan v2 · …», y **responde cada comentario de una persona**: «Corregido en Plan v2» o «No lo cambio porque …». Si el Planificador
   rechaza todos los hallazgos con su porqué, **no hay versión nueva**: la ronda anota y el plan sigue en vN. Con `auto_fix: false` pregunta antes («¿Lo corrijo?», que admite una indicación para el Planificador).
   **La corrección es el cambio mínimo que resuelve el hallazgo**: el Planificador toca sólo lo que el hallazgo señala. Si dice que una respuesta de la persona trae un costo, **cumple la respuesta y anota el costo** en Decisiones (no la rodea ni diseña cómo evitarlo; ej.: «Con la respuesta a i1, `merge` pausa si el token no informa la cuenta. Evitarlo pide guardar el id del comentario»). Lo que suma y no piden el pedido ni las respuestas lleva «Amplía el pedido:», también si lo pidió un lente; una alternativa o un costo que no adopta va en Decisiones, sin marca. Si el hallazgo sólo se resuelve apartándose de la respuesta, lo hace con «Se aparta de la respuesta a iN …:» o no lo corrige (`fixed: false`, con el porqué). Son instrucciones de los prompts: OMI no valida en código qué amplía el pedido y no cambia lo que guarda; con la marca la persona lo ve primero en «¿Implemento este plan?».
8. **Los que siguen.** El Implementador recibe el plan vigente y las notas de la última ronda que de verdad se revisó, y una indicación de la persona que contradice el plan manda sobre él. Los lentes de OMI de `pr` (salvo `completeness`) y su verificador reciben el plan vigente **como contexto**
   (marcado como sin revisar si ningún lente lo revisó). Apartarse del plan no es un hallazgo por sí solo, pero una decisión del plan que contradice el pedido sigue siendo un hallazgo. El verificador distingue las ampliaciones aprobadas del resto del plan.
   **`completeness`** no recibe el plan entero: recibe sólo las decisiones que empiezan con «Amplía el pedido:» cuando el número de la versión vigente coincide con el que la persona aceptó en «¿Implemento este plan?». OMI guarda ese número al responder **Sí** o **Sí, con una indicación**, antes del setup. La revisión del plan, `auto` y retomar con `/omi-flow` sin haber contestado **Sí** a esa pregunta no aprueban ampliaciones. Si una indicación contradice una ampliación, manda la indicación.

| `max_rounds: 2` | Qué pasa |
|---|---|
| Ronda 1, un hallazgo `medium` | El Planificador corrige: Plan v2, con su comentario «Plan v2 · …» |
| Ronda 2 | Revisa la v2 y sólo anota |

**Retomar.** Retomar después de cortar en `plan` **no vuelve a escribir el plan v1**: el plan está en el estado, y antes de publicar un comentario OMI busca su marcador en el issue (`<!-- omi-flow:plan:<flujo>:N -->`, de la cuenta que usa `gh`; si GitHub no dice quién es esa cuenta y el comentario ya está, pausa en vez de creerle al marcador: es la misma regla y el mismo mensaje que en la ronda, las respuestas y `pr`),
así un corte entre publicar y guardar no duplica nada. Con «¿Escribo el plan?» (`auto: false`) **No** saltea el plan y sigue; lo que pausa es **Esc**.

## Perillas y pausas

- Con `"auto": false`, OMI pregunta antes del step: **Sí** o **No**. Antes de `implementation` suma **Sí, con una indicación**
  (para el step); antes de abrir el PR y de mergearlo, no. Antes de `plan` también la suma (para el Planificador), y su **No** saltea el plan en vez de pausar.
- Toda pregunta es de sí o no, y en la TUI dice abajo «Esc pausa»:

  ```text
  Merge · issue #158
  PR #162 · 75a647a feat: los lentes reciben las indicaciones de la persona
  CI en rojo: fallaron `CI / tests (2)` y `CI / cierre`.
  Sí: lo paso a listo y espero el CI (hasta 30 min). Si el rojo sigue siendo reintentable, vuelvo a correr una vez los jobs que fallaron. Sólo lo mergeo con squash si el CI lo permite.
  ¿Mergeo el PR?
  Esc pausa
  → Sí
    No
  ```

  - **Sí** hace lo que se pregunta. **Sí, con una indicación** lo hace y le suma un texto tuyo; se ofrece sólo antes de `implementation` y de cada corrección.
  - **No** no lo hace. Si el flujo no puede seguir sin eso, pausa: `/omi-flow #N` lo retoma y es el sí a esa pregunta. Si es optativo (la revisión de `auto_review`), lo saltea.
  - **Esc** pausa en cualquier pregunta, optativa o no, también en el campo de la indicación. Retomar con `/omi-flow` es el sí a esa pregunta. En la revisión de `auto_review`, donde **No** saltea, es la forma de pausar.
- En `pr`, `auto` sigue siendo la confirmación antes de abrir el PR. Con lentes, dos perillas más preguntan en cada ronda:

  | Perilla en `false` | Cuándo pregunta | Opciones |
  |---|---|---|
  | `auto_review` | Antes de cada revisión | **Sí** o **No** (sigue a `merge` sin revisar; en `plan`, a `implementation` sin revisar el plan; para pausar, **Esc**) |
  | `auto_fix` | Antes de cada corrección | **Sí**, **Sí, con una indicación** (para el Implementador) o **No** (pausa) |

  En `plan` las dos perillas existen igual, con otro destino: **No** a `auto_review` sigue a `implementation` sin revisar el plan (y el plan, donde se envía como contexto de `pr`, va marcado como sin revisar), y la indicación de `auto_fix` es para el Planificador. Retomar con `/omi-flow` una pausa en esas preguntas es el sí a esa pregunta.
- Un step con `auto: false` no pregunta si ya tiene tu sí. Hay dos formas de darlo:
  - El `/omi-flow` que arranca un flujo (o **Enter** en Issues) es el sí al primer step que **pediría confirmación**. `disambiguation` no tiene perilla y `triage` con
    `auto: true` no pregunta, así que no se lo llevan. Con `triage` en `auto: false`, se lo lleva pero igual pregunta por su resultado (esa pregunta no se contesta de antemano), y
    `implementation` pregunta también.
  - Si pausaste en la pregunta de un step, el `/omi-flow` que lo retoma es el sí a esa pregunta.
- El sí queda guardado en el flujo: reintentar un fallo de ese step no vuelve a preguntar. Los steps que siguen preguntan.
- Un step que se pausó antes de llegar a su pregunta (un error al leer el PR, un **Esc**) pregunta al retomarlo: nadie
  vio la pregunta.
- Con el `.omi/flow.json` de este repo (`triage`, `plan`, `pr` y `merge` en `auto: true`; `plan` y `pr` con `auto_review` y `auto_fix` en `true`; `implementation` en `auto: false`):
  - Con «con plan», `plan` corre solo y usa el sí del arranque; como `implementation` tiene `auto: false`, antes de implementar OMI pregunta **¿Implemento este plan?**: la persona aprueba el plan antes del código (y puede darle una indicación al Implementador).
  - Con «sin plan», `plan` se saltea y `implementation` usa el sí del arranque: `/omi-flow #143` implementa sin preguntar. Si el setup falla o lo pausás con **Esc**, retomarlo tampoco pregunta.
  - Abre el PR y revisa cada ronda sin preguntar (`auto` y `auto_review` de `pr`). **No pregunta «¿Lo corrijo?» ni «¿Mergeo el PR?»**: con `auto_fix` y `merge.auto` en `true` corrige lo que abre ronda y mergea solo. Eso no quita las pausas: un fallo, un control del flujo (CI, gates, un comentario sin tratar, una cuenta de `gh` que no se puede comprobar) todavía lo pausa, y `/omi-flow` lo reintenta.
  - Con `merge.auto: false` sí pregunta «¿Mergeo el PR?» y muestra el estado del CI. Si pausaste en esa pregunta, `/omi-flow` cuenta como **Sí**: retoma el merge sin volver a preguntar e incluye el reintento de CI si todavía no se usó. Si falló leer el PR antes de preguntar, `/omi-flow` reintenta y pregunta. Con `auto_fix: false`, igual, pregunta «¿Lo corrijo?» antes de cada corrección.
- Ante un error pasajero de GitHub (HTTP 500, 502, 503 o 504, límite secundario de uso, conexión cortada o timeout), OMI reintenta las consultas hasta tres veces (no la descarga de artefactos): espera **5 s, 15 s y 45 s** después de cada fallo. Entre los errores de red cuentan `connection refused`, `network is unreachable`, `no such host`, `error connecting to`, `unexpected EOF`, `operation timed out` y `request timed out`. En un flujo abierto el panel avisa, por ejemplo «GitHub respondió 503, reintento en 5 s». **Esc** corta la espera y pausa el flujo. Antes de que exista el flujo, las lecturas del arranque se reintentan sin aviso en el panel.
- Al abrir un PR, OMI vuelve a buscarlo por rama; al publicar un comentario o una respuesta, busca su marca y autor en el destino. Si lo encuentra, sigue sin publicar de nuevo; si la búsqueda confirma que no está, puede repetir la publicación. Las demás escrituras no se reenvían automáticamente.
- Si un fallo impide seguir (no es pasajero, se agotan los reintentos o no se puede comprobar una escritura), el flujo pausa con el motivo; `/omi-flow` reintenta ese step. Si falla el arranque antes de crear el flujo, se informa el error sin guardar una pausa. Un lente de workflow que falla queda sin resultado: la ronda puede seguir si otro lente dio resultado.
- Con el flujo pausado, el chat es libre y trabaja sobre el worktree hasta `/omi-flow stop`.
- Cerrar OMI con el flujo corriendo lo deja pausado.

## `.omi/flow.json`

Dice qué steps corren y con qué perillas. Sin archivo vale el default, que pide confirmación en todo. Un archivo inválido no
arranca nada y dice qué está mal.

| Step | Perillas |
|---|---|
| `disambiguation` | ninguna |
| `triage` | `auto` |
| `plan` | `auto`; con `lenses`: `auto_review`, `auto_fix` y `max_rounds` (por defecto 2) |
| `implementation` | `auto`, `setup` (comandos), `gates` (comandos), `max_attempts` (por defecto 3) |
| `pr` | `auto`; con `lenses`: `auto_review`, `auto_fix` y `max_rounds` (por defecto 2) |
| `merge` | `auto`, `method` (`squash`, `merge` o `rebase`; por defecto `squash`) |

El de este repo:

```json
{
  "version": 1,
  "steps": [
    { "id": "disambiguation" },
    { "id": "triage", "settings": { "auto": true } },
    { "id": "plan",
      "settings": { "auto": true, "auto_review": true, "auto_fix": true, "max_rounds": 2 },
      "lenses": [{ "id": "refuter" }, { "id": "consistency" }, { "id": "completeness" }, { "id": "security" }] },
    { "id": "implementation",
      "settings": { "auto": false, "setup": ["npm ci"], "gates": ["npm run typecheck", "npm test"], "max_attempts": 3 } },
    { "id": "pr",
      "settings": { "auto": true, "auto_review": true, "auto_fix": false, "max_rounds": 2 },
      "lenses": [{ "id": "consistency" }, { "id": "quality" }, { "id": "breaking_changes" }, { "id": "best_practices" }, { "id": "security" }] },
    { "id": "merge", "settings": { "auto": false, "method": "squash" } }
  ]
}
```

El umbral de confianza sale de `settings.confidence` (`what` y `how`, 80 por defecto): `disambiguation` pregunta lo que está bajo él, salvo lo que el pedido ya responde con una cita que está en lo que vio el modelo (sin una cita así, vale el umbral, que no cambia), y el Implementador decide si pregunta con `omi_ask`. Como el archivo se lee de
`origin/main` fijado al arrancar, un cambio rige recién en el flujo siguiente.

## Estado

Vive en `<git-common-dir>/omi/flow/<N>.json`, con lock y revisión: un guardado no pisa otro. Un pedido en texto o del chat todavía no tiene issue mientras corre
`disambiguation`: su estado es **provisorio**, con un id propio (`draft-<id>.json`, con `issue.number` en 0), y pasa a `<N>.json` (revisión 0) cuando se crea el issue; la sesión lo
retoma con `/omi-flow`. El provisorio guarda el número del issue apenas GitHub lo confirma: si falla algo después, `/omi-flow` sigue con ese issue y no crea otro, y pasarlo a `<N>.json`
es idempotente (un corte entre guardar `<N>.json` y borrar el provisorio no pisa lo que ese flujo ya avanzó). El ancla de la sesión pasa al issue apenas se guarda. Guarda el pedido que tomó
`disambiguation` (de dónde vino, el texto tal cual, los comentarios del issue que cuentan, la exploración y las inferencias con su respuesta; una resuelta por el pedido lleva `by: "request"` y su cita en la resolución: una versión anterior de OMI no lee un estado así), los archivos que el repo principal
traía sin commitear al arrancar un pedido sin issue, el triage, el plan (cada versión, con su comentario y si la sección del issue la muestra o la enlaza, y las rondas de `plan`, con la misma forma que las de `pr`, sin commit ni push), el issue, la base fijada,
el worktree, el step, los gates de base, el commit, las indicaciones, el PR, las rondas de `pr` (el commit revisado, los hallazgos, lo que
se hizo con cada uno, los lentes que lo vieron, lo que descartó el verificador, los comentarios que no pedían nada, los lentes que dieron resultado, los lentes sin resultado, las notas de los lentes de workflow y lo ya publicado), los comentarios procesados, la clase de los que `merge` clasificó y todavía no entraron en una ronda, y el commit del merge. Un flujo que corre en otro OMI vivo no se toma
desde esta sesión.

## Perfiles

La tabla de Perfiles (OMI › **p**) muestra el **Orquestador**, que es el modelo del chat, la **Exploración** (clave `explorer`, la llamada de `disambiguation` que lee el repo; vacía, usa el
Orquestador), el **Planificador** (clave `planner`, el de `plan`; vacía, usa el Orquestador), una fila por cada lente de `plan` (`plan · <lente>`, clave `plan.<lente>`: los siete que acepta
`.omi/flow.json`, no sólo los del default) con su verificador (`plan · verificador`, clave `plan.verificador`), el **Implementador**, una fila por cada
lente de `pr` del default más `completeness`: `pr · consistency`, `pr · quality`, `pr · breaking_changes`, `pr · best_practices`, `pr · security` y `pr · completeness` (clave
`pr.<lente>`), y la del verificador, `pr · verificador` (clave `pr.verificador`). Un lente de workflow (`claude_review`) no usa modelo de OMI y no tiene fila. Lo elegido en otras filas queda guardado para los
steps que las usen. El Implementador toma el modelo mientras trabaja
y lo devuelve al cerrar o pausar el step; mientras tanto, el Orquestador no lo pisa. Un lente, o el verificador, con la fila vacía usa
el modelo del Orquestador.

El valor inicial de cada fila `pr · <lente>` sale de «Review local», la fila del harness anterior: al leer el catálogo se copia de
una vez a las seis filas y recién después se borra, sin pisar una que ya elegiste. Un perfil del formato anterior con 128 filas puede quedar con hasta 139 tras las migraciones. La fila `pr · verificador` no sale de ninguna
vieja: empieza vacía. La fila **Exploración** toma el valor de «Explorar» (`explore`), con el mismo criterio. «Clasificar» (`classify`) ya no existe: el triage lo
hace el Orquestador, y si un perfil la tiene, se borra al leerlo. Las inferencias y el triage usan el modelo del Orquestador.

Las filas de `plan` heredan lo elegido en las del harness anterior, con el mismo criterio: **Planificador** sale de «Planificar» (`plan`) y cada `plan · <lente>`, de «Verificar» (`verify`), copiado de
una vez a las siete y recién después borrado, sin pisar una ya elegida. `plan · verificador` empieza vacía. Sin esas claves en el perfil guardado, las filas nuevas empiezan vacías.
