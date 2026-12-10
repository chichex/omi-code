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
| `/omi-flow arreglá el login` | Crea el issue con ese texto y arranca |
| `/omi-flow` | Retoma el flujo pausado de la sesión |
| `/omi-flow status` | En qué step está y qué espera |
| `/omi-flow stop` | Pausa el flujo y vuelve al repo principal. `/omi-flow #N` lo retoma; no borra nada |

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

- **Esc** pausa el flujo, como **Pausar**. Si el Implementador tiene el turno, lo corta. Vuelve el editor y `/omi-flow` lo retoma.
  Si la pausa no se puede guardar (por ejemplo, porque otro proceso tiene el estado del flujo), la sesión lo suelta como
  `/omi-flow stop`: vuelve al repo principal y avisa por qué.
- **c** pide una indicación. Le llega al Implementador si está trabajando, o al step siguiente si OMI corre algo por su
  cuenta. Las de antes del PR van en su cuerpo; las de después quedan en el estado del flujo. El flujo sigue mientras
  escribís: si llega a una pregunta, la pregunta espera a que termines; si termina, OMI avisa que no anotó el texto. Si le
  llega al Implementador mientras corren los gates de su cierre, el step no se cierra: la atiende y vuelve a cerrar.

Las preguntas de OMI bajan el panel mientras esperan la respuesta. Con el flujo pausado o terminado no hay panel.

## Qué pasa al arrancar

1. **Issue.** Lee el issue, o lo crea con el texto del pedido.
2. **Base.** Hace `fetch` y fija el commit de `origin/main`. De esa base salen el worktree y el `.omi/flow.json` que vale para
   todo el flujo: un cambio en `main` rige recién en el flujo siguiente.
3. **Worktree.** `<repo>-worktrees/omi-<N>`, en la rama `omi/<N>-<slug>`. Si el repo principal tiene cambios sin commitear,
   los lleva al worktree y avisa.
4. **Sesión.** La sesión queda atada al worktree: `read`, `edit`, `write`, `grep`, `find`, `ls` y `bash` trabajan ahí, y las
   tools de archivos rechazan rutas de afuera, también las absolutas y las que salen por un symlink. La bienvenida, el pie y la
   lateral muestran el flujo y su worktree.

## Steps

Los steps corren en el orden de `.omi/flow.json`. Hoy existen `disambiguation`, `implementation`, `pr` y `merge`; los que todavía
no existen (`triage`, `plan`, `ship` y los steps propios) se saltean con un aviso y quedan anotados en el estado.

- **`disambiguation`.** Por ahora deja pasar el pedido tal cual. La Fase 4 lo convierte en preguntas.
- **`implementation`.**
  1. OMI corre el `setup` y los `gates` sobre la base, antes de tocar código. Así se sabe qué ya estaba en rojo. Pueden tardar
     minutos: el chat y el pie muestran qué comando corre («npm test (3 de 3)»). Cada comando espera su turno en la cola de checks
     del repo, para no correr dos `npm test` de distintos worktrees a la vez.
  2. Trabaja el **Implementador**, con el modelo de su fila en Perfiles (o el del chat, si está vacía). Lee y edita el worktree,
     sin bash. Tiene tres tools:
     - `omi_flow_gates`: corre los gates (o el setup) y devuelve la salida de los que fallan. No gasta intentos.
     - `omi_flow_git`: status, commits del flujo y diff contra la base.
     - `omi_flow_done`: cierra el step. OMI corre los gates; si pasan, commitea con el mensaje del Implementador, sin hooks. Si
       no, gasta un intento y le devuelve la salida. Al agotar `max_attempts`, el flujo se pausa.
  3. El commit lleva lo que cambió el Implementador. Lo que dejaron el setup y los gates (coverage, builds) queda afuera y se avisa.
- **`pr`.** Push del commit y PR draft con `Closes #N`, titulado con el commit. Si la rama ya tiene PR, lo reusa: un corte no
  abre otro.
- **`merge`.** Lo hace OMI, como `pr`:
  1. Mira el PR. Si ya está mergeado (en GitHub, o por un corte entre el merge y el guardado), el step termina bien y anota el
     commit del merge, sin volver a mergear. Si se cerró sin merge, el flujo termina con ese motivo, sin error. Si avanzó a
     otro HEAD, pausa: OMI mergea sólo el commit que pasó los gates.
  2. Con `auto: false`, pregunta **Seguir** o **Pausar**, salvo que ya tenga tu sí (ver Perillas). El sí queda guardado: un
     corte durante la espera no vuelve a preguntar.
  3. Pasa el PR draft a listo.
  4. Espera el CI hasta 30 min, mirando cada 20 s. Un check en rojo pausa enseguida con los que fallaron; el plazo vencido, con
     los que siguen pendientes. Una lectura de GitHub que falla de a ratos no corta la espera; tres seguidas, sí. Si en un
     minuto no aparece ningún check, el PR no tiene CI: si la rama exige alguno, GitHub rechaza el merge y el flujo pausa.
  5. Mergea con el `method` de settings y el SHA revisado: si el PR avanzó, GitHub lo rechaza. Nunca con bypass de admin. Si
     GitHub no puede mergear (protección de la rama, conflictos, permisos), pausa con su motivo. El merge se confirma leyendo el
     PR, nunca repitiendo el pedido.
  6. El commit del merge queda en el estado para `ship`.

Al terminar, la sesión vuelve al repo principal. Si el PR se mergeó o se cerró, borra el worktree; la rama queda con sus
commits. Si el worktree tiene cambios que no son del flujo, no lo borra y avisa con la ruta. Lo que dejaron el setup y los gates
no cuenta como cambio de la persona. Un flujo sin `merge` termina en el PR draft y su worktree queda.

**No es un sandbox.** Que el Implementador no tenga bash quiere decir que no elige comandos: los de `setup` y `gates` salen de
`.omi/flow.json`. Pero esos comandos corren el código del worktree, que el Implementador edita, con tus credenciales. Un pedido
de un issue ajeno se lee antes de correrlo.

## Perillas y pausas

- Con `"auto": false`, OMI pregunta antes del step: **Seguir**, **Comentar** (una indicación para el step) o **Pausar**.
- Un step con `auto: false` no pregunta si ya tiene tu sí. Hay dos formas de darlo:
  - El `/omi-flow` que arranca un flujo (o **Enter** en Issues) es el sí al primer step que hace algo.
  - Si pausaste en la pregunta de un step, el `/omi-flow` que lo retoma es el sí a esa pregunta.
- El sí queda guardado en el flujo: reintentar un fallo de ese step no vuelve a preguntar. Los steps que siguen preguntan.
- Un step que se pausó antes de llegar a su pregunta (un error al leer el PR, un **Esc**) pregunta al retomarlo: nadie
  vio la pregunta.
- Con el `.omi/flow.json` de este repo:
  - `/omi-flow #143` implementa sin preguntar. Si el setup falla o lo pausás con **Esc**, retomarlo tampoco pregunta.
  - Después pregunta «¿Abro el PR draft?» y «¿Mergeo el PR?».
  - Si pausaste en «¿Mergeo el PR?», `/omi-flow` mergea sin volver a preguntar: pausar, revisar y retomar es decir «ya lo revisé».
  - Si falló leer el PR antes de preguntar «¿Mergeo el PR?», `/omi-flow` reintenta y pregunta.
- Todo fallo pausa con el motivo; `/omi-flow` reintenta ese step.
- Con el flujo pausado, el chat es libre y trabaja sobre el worktree hasta `/omi-flow stop`.
- Cerrar OMI con el flujo corriendo lo deja pausado.

## `.omi/flow.json`

Dice qué steps corren y con qué perillas. Sin archivo vale el default, que pide confirmación en todo. Un archivo inválido no
arranca nada y dice qué está mal.

| Step | Perillas |
|---|---|
| `disambiguation` | ninguna |
| `implementation` | `auto`, `setup` (comandos), `gates` (comandos), `max_attempts` (por defecto 3) |
| `pr` | `auto` |
| `merge` | `auto`, `method` (`squash`, `merge` o `rebase`; por defecto `squash`) |

El de este repo:

```json
{
  "version": 1,
  "steps": [
    { "id": "disambiguation" },
    { "id": "implementation",
      "settings": { "auto": false, "setup": ["npm ci"], "gates": ["npm run typecheck", "npm test"], "max_attempts": 3 } },
    { "id": "pr", "settings": { "auto": false } },
    { "id": "merge", "settings": { "auto": false, "method": "squash" } }
  ]
}
```

## Estado

Vive en `<git-common-dir>/omi/flow/<N>.json`, con lock y revisión: un guardado no pisa otro. Guarda el issue, la base fijada,
el worktree, el step, los gates de base, el commit, las indicaciones, el PR y el commit del merge. Un flujo que corre en otro OMI vivo no se toma
desde esta sesión.

## Perfiles

La tabla de Perfiles (OMI › **p**) muestra el **Orquestador**, que es el modelo del chat, y el **Implementador**. Lo elegido
en otras filas queda guardado para los steps que las usen. El Implementador toma el modelo mientras trabaja y lo devuelve al
cerrar o pausar el step; mientras tanto, el Orquestador no lo pisa.
