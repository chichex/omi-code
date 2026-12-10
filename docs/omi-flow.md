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
| `/omi-flow arreglá el login` | Crea el issue con ese texto y arranca |
| `/omi-flow` | Retoma el flujo pausado de la sesión |
| `/omi-flow status` | En qué step está y qué espera |
| `/omi-flow stop` | Pausa el flujo y vuelve al repo principal. `/omi-flow #N` lo retoma; no borra nada |

Una sesión tiene un solo flujo a la vez. Mientras corre, lo que escribís le llega al flujo como indicación: al Implementador
si está trabajando, o al step siguiente si OMI está corriendo algo por su cuenta. Las de antes del PR van en su cuerpo;
las de después quedan en el estado del flujo.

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
  2. Con `auto: false`, pregunta **Seguir** o **Pausar**. El sí queda guardado: un corte durante la espera no vuelve a preguntar.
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
