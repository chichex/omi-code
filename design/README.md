# OMI Code — revisión 03: terminal, no dashboard web

`omi-code-preview.html` es la **referencia visual del rediseño de la TUI**, no una captura del runtime. Esta revisión acompaña la implementación local: lateral de 41 columnas, negro uniforme, bloques rectangulares, sesión agrupada e indicadores de círculos. No certifica paridad visual con el runtime. `omi-code-preview-v1.html` se conserva sólo como referencia histórica.

La maqueta usa restricciones de terminal: una sola celda monospace, filas enteras y marcos de caracteres. Los controles de revisión del navegador no forman parte de OMI.

El lenguaje visual de legibilidad (#122: estados, permisos y tipos de cambio con símbolo, texto y color) lo define el runtime y se describe en **Lenguaje visual común · contrato del runtime**. El HTML **no lo simula**: no se actualizó para esta iniciativa y no es evidencia de ella; lo valida la suite con los renderers reales.

## Abrir

Abrí `omi-code-preview.html` directamente en el navegador. No requiere dependencias, instalación, servidor, red, fuentes externas ni build.

## Contrato visual

- **Una sola tipografía, tamaño y alto de línea en toda la TUI**, incluidos los diálogos. El selector de letra exterior representa la configuración del terminal; no es una capacidad de OMI para cambiar la fuente del usuario.
- El ancho de celda se mide con la fuente monospace del navegador. Cada fila ocupa un alto de línea. No se escala la ventana con `transform` para hacerla entrar.
- Presets **132 × 40**, **160 × 44**, **110 × 32**, **110 × 26** y **80 × 24**, más tamaño automático. Se limitan al espacio disponible y se informan las dimensiones efectivas debajo. **Grilla** permite inspeccionar las celdas.
- Cabecera: tres filas. Pie: tres filas. Editor de Chat: cuatro filas, dentro de la columna de conversación. El resto es contenido.
- La lateral ocupa **41 columnas, incluidos sus marcos**. Está disponible desde **110 columnas y 26 filas**; por debajo se oculta sin convertirse en un drawer móvil. F4 la oculta completa independientemente de qué bloques estén habilitados. Los comandos siguen disponibles.
- **Proyecto, Sesión, GitHub Actions, OMI, Subagentes y Recursos** usan rectángulos de caracteres, con título y bordes laterales. Con alto suficiente, cada bloque tiene marco completo; cuando falta alto comparten bordes contiguos y compactan el contenido. No se recortan los bloques inferiores para conservar los superiores. El espacio libre queda al final.
- La lateral usa negro uniforme **`#000000`**, sin tintes, franjas ni colores de fondo por sección. El resto conserva la paleta existente: conversación `#050607`, cabecera/pie `#15191c` y bordes `#292f34`. El color del texto conserva jerarquías, actividad, advertencias y errores. Los mensajes propios mantienen su tratamiento (`▌ Vos`, fondo verde oscuro); no se rediseñan las otras vistas. En el runtime el tema claro conserva una lateral blanca accesible.
- Bordes e indicadores son caracteres, no barras gráficas CSS. No hay SVG, avatares, sombras, esquinas redondeadas, blur, chips ni tamaños de fuente particulares por componente.

### Bloques de la lateral

- **Proyecto:** repo, rama, ubicación y cambios. `↑N ↓N` cuenta commits respecto al upstream local del último fetch, no archivos sin commit. `Al día (local)` evita presentar ceros como actividad. En el runtime, ausencia de upstream y errores se informan como tales, nunca como ceros; la maqueta no simula todos esos casos. El detalle explica `git fetch`, sin ejecutarlo, y que un worktree no es un sandbox.
- **Sesión:** modelo y proveedor, esfuerzo de razonamiento, contexto con porcentaje y tokens usados / límite. El nombre del modelo no lleva un puntaje de calidad inventado. Clic en modelo o esfuerzo abre el selector; clic en contexto abre `/omi-context`.
- El razonamiento usa **seis círculos `●○`** y el esfuerzo configurado: **off = 0, minimal = 1, low = 2, medium = 3, high = 4, xhigh = 5, max = 6** llenos. No representa velocidad ni calidad del modelo. El selector sólo ofrece los esfuerzos del catálogo simulado para ese modelo; el indicador refleja la selección, no un rating.
- El contexto usa **diez círculos**, valor porcentual y tokens; cada círculo aproxima un décimo de ocupación. La maqueta conoce el cero del escenario Inicio; el runtime debe mostrar `—` cuando no conoce el uso, no inventar un cero. `/compact` sigue siendo explícito. No hay desglose ficticio por sistema/chat/tools.
- **Sólo fuera de Inicio**, Sesión incluye entrada, salida, caché y costo de ejemplo. En compacto se abrevian como **E** (entrada), **S** (salida), **C** (caché) y **$** (costo). Son datos simulados de consumo, no cuota ni saldo del proveedor, ni una promesa de medición real del HTML.
- **GitHub Actions:** Claude reviews y Releases, con ejecución, antigüedad y hasta dos ejemplos por workflow en la maqueta. Se reduce a un resumen por workflow si falta alto, sin ocultar OMI. Un check indica ejecución exitosa, no aprobación del PR. Clic o `/omi-actions` abre el detalle. No lanza reviews ni releases.
- **OMI:** proyecto vinculado o estado no disponible / sin vincular. Clic abre la vista de sólo lectura con servicios y ambientes de ejemplo. `running` no se presenta como health check; las operaciones siguen en Chat y conservan las confirmaciones del runtime.
- **Subagentes:** activos y en cola, agente, estado, tool y tiempo cuando hay espacio; un resumen contiguo en compacto. Sin tareas dice `Sin subagentes activos`. Trabajando tiene tareas simuladas y otros escenarios no iniciales tienen una tarea terminada. Clic o `/omi-subagents` abre IDs, tareas, estados, tiempos, turnos y la explicación para cancelar un lote, sin almacenar outputs privados.
- **Recursos:** CPU, RAM y disco usan **diez círculos `●○` más valores numéricos**, nunca barras de bloques sólidos. Los datos son del host `chichex-linux` de ejemplo, no del Mac que muestra el HTML. El consumo de OMI aparece por separado con espacio suficiente y siempre en el detalle; no suma herramientas ni subprocesos. Recursos exigidos eleva los valores y marca advertencias, sin inventar éxito ni salud.

### Pie y personalización

- El modelo mantiene una fila propia en el pie: nombre destacado y, según el ancho, proveedor, **el mismo patrón de razonamiento** y `Ctrl L cambiar`. En panes angostos se prioriza el nombre sin mezclarlo con la ubicación del repo.
- **Ocultar Sesión también lleva el contexto al pie**, aunque los otros bloques de la lateral sigan visibles. Lo mismo sucede con F4 y en panes angostos. El acceso conserva porcentaje y tokens, con diez círculos cuando entran, y abre el detalle.
- **`Personalizar lateral >`** queda al pie de la lateral; también se abre desde la paleta o **`/omi-sidebar-settings`**. El modal tiene un checkbox por bloque: **↑↓** navega, **Espacio / Enter** alterna, **Ctrl+S** guarda, **Esc** cancela y **r** restablece todos visibles en el borrador. Restablecer no guarda hasta confirmar con Ctrl+S. Las acciones también tienen alternativa por clic.
- La maqueta guarda preferencias **sólo en el estado local en memoria**, sin `localStorage`: recargar restablece los bloques visibles. Cancelar no cambia lo guardado. Aun ocultando todos, queda el acceso para personalizar. Ocultar un bloque no desactiva su comando ni las verificaciones de seguridad del runtime.

## Progreso del harness · contrato del runtime

El runtime agrega **6 · Progreso**, accesible por Ctrl 6, pestaña/clic, paleta o `/omi-workflow`. Sigue el renderer y las superficies de las vistas de sólo lectura: título, ayuda, filas monospace y scroll con flechas/PgUp/PgDn/Home/End/rueda; Esc vuelve a Chat. No tiene botones de ejecutar, aprobar ni publicar. Muestra las etapas del catálogo real del harness, en orden, con `>` en la actual, símbolo y estado textual, **Previsto** y **Real** separados; desconocido/condicional/no aplicable no se confunden con cumplido. La combinación inline/subagente y los lentes aislados tienen etiquetas explícitas.

El bloque lateral **PROGRESO · #N** reemplaza Issue activo y respeta su preferencia de visibilidad. Con altura suficiente muestra todas las etapas; al compactar conserva los otros bloques, bloqueo y contadores e indica **Ctrl6** para consultar la pantalla completa, sin scroll lateral ni quitar paneles inferiores. Clic y `/omi-progress` conservan el detalle. Ocultar la lateral no impide abrir la pantalla 6.

El HTML revisión 03 conserva los cinco escenarios/vistas anteriores y **no simula el nuevo proceso**: este contrato describe la ampliación del runtime, no afirma paridad visual nueva ni mantiene otro catálogo de etapas en JavaScript. La validación automática usa el renderer real con temas claro/oscuro, resize y panes estrechos; no sustituye una revisión humana en terminal.

## Lenguaje visual común · contrato del runtime

La TUI se lee como un panel de estado de terminal: primero el estado y lo que requiere atención, después la siguiente acción o las teclas y al final el detalle técnico, que sigue a la vista. **El color nunca es la única señal**: cada estado lleva símbolo, texto y color, y se lee igual en un terminal sin color. El mismo estado usa el mismo color en todas las vistas y en los temas claro y oscuro. Una sola grilla monospace; no hay chips, barras gráficas ni fondos por sección.

**Estados** (`src/tui/workspace/semantics.ts`). Cargado, vacío, en espera, desactualizado, desconocido, no aplica, bloqueo y fallo no se confunden:

| Símbolo y texto | Color | Significa |
| --- | --- | --- |
| `✓ ok` | éxito | Observado y correcto. Un check de Actions no es una aprobación. |
| `● en curso` | acento | Hay actividad real en este momento. |
| `◷ en espera` | advertencia | Espera algo, sin fallar. |
| `△ requiere atención` | advertencia | Conviene mirarlo; no bloquea por sí solo. |
| `■ bloqueado` | error | No puede seguir hasta que se resuelva. |
| `✗ falló` | error | Un fallo observado. Nunca se esconde dentro de un grupo exitoso. |
| `↻ desactualizado` | advertencia | El dato es una lectura anterior; no se presenta como vigente. |
| `? desconocido` | apagado | No se sabe. No se infiere un éxito ni un avance. |
| `· vacío` | tenue | Se consultó y no hay nada. |
| `– no aplica` | tenue | No corresponde en este contexto. |
| `… consultando` | apagado | Todavía se está leyendo. |

**Permisos** (quién decide un efecto). Un permiso no es un estado y no reutiliza sus símbolos:

| Símbolo y texto | Significa |
| --- | --- |
| `◆ requiere confirmación` | Pide tu sí antes del efecto. |
| `▶ automático` | Sigue sin preguntar, dentro de lo que la política permite. |
| `○ manual` | Espera tu comando. |
| `– no aplica` | No corresponde. |

**Tipos de cambio** en Cambios, con letra y texto: `N nuevo`, `M modificado`, `E eliminado`, `R renombrado`, `C copiado`, `T tipo`, `! conflicto` y `? desconocido`. La fila seleccionada se resalta con el acento; la letra y el texto siguen diciendo el tipo.

### Por pantalla

- **OMI:** de arriba abajo, **FALTA CONFIGURAR**, **PROYECTO OMI**, **FOUNDATIONS** (un permiso por acción: Arranque, Receta y Push + PR draft), **LIFECYCLE** (Review, Fix, Land y Ship, cada uno con su permiso), **CONTINUIDAD**, **DETALLE TÉCNICO** y **OPERACIONES OMI**. **Push + PR draft no incluye merge.** Continuar automáticamente no autoriza efectos: la continuidad no concede ningún permiso. Si la KB tiene una revisión del lifecycle sin aceptar en esta máquina, LIFECYCLE avisa antes de sus filas que esos permisos todavía no rigen. Hashes, origen, workflow, modelo, destinos y presupuesto están en el detalle técnico, a la vista. Un proyecto OMI sin vincular es opcional y se dice una vez.
- **Lateral:** el bloque OMI dice **Sin vincular (opcional)** una sola vez, sin tono de error ni fila de relleno. Las corridas de Actions del mismo workflow, rama y título se agrupan en una fila con su conteo (`×3 ✓2 ✗1`); sin rama comprobada no se agrupan. Cada corrida sigue en el detalle. Los bloques vacíos no ocupan filas de relleno y sus preferencias siguen en **Personalizar lateral**.
- **Progreso:** arriba la etapa actual, la actividad, el bloqueo y, sólo si el harness lo informa, **Requiere tu intervención · depende de la persona**. Después, una fila por etapa; **Previsto** y **Real** quedan en un segundo nivel. No se infiere avance, intervención ni checks. Sigue siendo de sólo lectura.
- **Issues y PRs:** el título lleva el ancho; a la derecha, el estado accionable (`✓ Listo para retomar`, `◷ Pendiente`, `△ Revisar`, `? Registro no disponible`, `· Sin triage`, `◷ Borrador`). El estado no se corta: si no entra, queda su símbolo. Tipo, worktree y autor están en el detalle.
- **Cambios:** agrupa los archivos por carpeta, con su conteo; el tipo va con letra y texto y los contadores `+líneas −líneas` a la derecha. En el diff quedan fijos el título, los controles y el archivo que se mira: el archivo queda fijo arriba mientras se recorre.
- **Perfiles:** antes de la grilla, el perfil de **Esta sesión**, el del **Trabajo activo** y el **Predeterminado**, con una línea si difieren. En ancho reducido se muestra un perfil legible y ← → recorren los demás. Editar, guardar y cancelar no cambian.
- **Chat:** los resúmenes plegables muestran el resultado observado con símbolo y color; un fallo se pinta como tal y el comando, la salida y los mensajes completos siguen al expandir.
- **Confirmaciones:** el texto empieza por el efecto y el destino, sigue con la identidad exacta (por ejemplo, el SHA completo) y los checks relevantes (en Land, también las reviews), y deja las advertencias al final, con `△`. El título nombra el efecto: «Mergear PR #N a `base`» en `omi_pr_merge` y «Mergear el PR #N» en Land (`/omi-work land`), que da la base en la primera línea («Integra el PR #N en `base` con squash…»). Un check sin terminar se muestra `● corriendo`, uno que falló (también error, cancelado o vencido) `✗ falló` y uno sin resultado `? sin resultado`, que nunca cuenta como ok. Los diálogos nativos, los permisos y la aprobación no cambian: el orden del texto no habilita ni exige nada nuevo.

### Validación

La suite prueba los renderers reales, no este HTML: cada vista en tema claro y oscuro, a **132 × 40** y a **80 × 24**, con y sin lateral, con textos largos, controles, foco, scroll, clic y atajos. En alto o ancho reducido se oculta primero el detalle secundario y se conservan el estado, el contexto de la selección y los controles. No sustituye una revisión humana en terminal.

## Qué revisar

1. **Inicio:** bienvenida breve y sin conversación inventada; Sesión no muestra consumo ni costo de ejemplo.
2. **Conversación:** mensaje del usuario, respuesta, tool plegable, archivos y editor, conservando sus interacciones.
3. **Trabajando:** actividad, herramientas resumidas en gris y subagentes simulados. No se permite cambiar modelo durante el turno de ejemplo.
4. **Contexto alto:** círculos, porcentaje y advertencia coherentes; elegir una ventana menor impide aplicar el cambio hasta resolver el exceso.
5. **Recursos exigidos:** CPU/RAM/disco con valores elevados y advertencias; el detalle separa host y proceso OMI.
6. **Sin GitHub / OMI:** no se sustituyen errores por checks exitosos ni ambientes saludables.
7. **Repo principal / Worktree** y **sin proyecto / vinculado:** escenarios independientes con paths, PR y servicios de ejemplo, sin inferir una vinculación inexistente.
8. **110 × 26:** bloques compactos contiguos con todos los títulos, contexto y recursos; **132 × 40 / 160 × 44:** marcos completos cuando hay espacio. El tamaño efectivo depende de la ventana del navegador.
9. **Personalización:** guardar, cancelar, restablecer, ocultar todos, recuperar Sesión y verificar el contexto en el pie sin ella.
10. **80 × 24 / F4:** sin lateral, conservando pie, editor, vistas y comandos.

## Interacciones conservadas

- Clic en **1 Chat / 2 Issues / 3 PRs / 4 Cambios / 5 OMI**, o **Control 1–5**. En panes angostos se conservan los cinco números y el nombre de la vista activa.
- **Control K:** paleta; **Control L:** selector de modelo; **F4:** lateral. **Esc:** cierra el diálogo o vuelve a Chat desde las vistas de sólo lectura.
- Cambios muestra `+líneas` y `−líneas`, acortando la ruta cuando falta ancho; flechas seleccionan, Enter abre un extracto de diff y Backspace vuelve a la lista. Los conteos y el diff son inventados.
- Issues y PRs conservan listas separadas de todo el repo; flechas seleccionan y Enter o clic abre un detalle ilustrativo. El runtime consulta la descripción sólo al abrirla.
- En Worktree, `[ PR #51 ↗ ]` junto a la rama mantiene su ancho y el asterisco de dato desactualizado cuando corresponde. Su clic sólo avisa que es una maqueta; `/omi-pr` muestra la URL. En el runtime abre el navegador, con el comando como alternativa por teclado.
- Las herramientas consecutivas se representan con resúmenes grises `Read 3 files`, `Edited 2 files` y `Ran 3 shell commands` (o `Running` en Trabajando). Clic, **Ctrl+O**, `/omi-output` o la paleta alternan el detalle de ejemplo. El HTML usa un único estado de expansión para todos los grupos; el runtime permite abrir cada grupo por separado. En el runtime, errores/abortos se colapsan en grupos separados con el color de error: `Failed 2 shell commands`, `Failed to read 2 files`, `Failed to edit 1 file`, `Failed to write 1 file`, `Failed 3 searches` o `Failed omi_project_status 2 times`. Cuentan intentos fallidos aunque repitan una ruta, no rutas distintas como las lecturas/ediciones/escrituras exitosas. Expandir revela los detalles originales de Pi, incluidos errores/abortos; las imágenes siguen visibles con su presentación nativa. La maqueta no simula estos grupos fallidos. Clic en Proyecto o Recursos abre ubicación o recursos completos. Ningún clic ejecuta comandos.
- El selector permite buscar modelo/proveedor, favoritos en memoria, Ctrl F para filtrar, Ctrl S para marcar, revisar la elección, ajustar razonamiento con izquierda/derecha y Enter para aplicar. Esc cancela. `#models` lo abre directamente.
- El editor reconoce `/omi`, `/model`, `/omi-model`, `/omi-context`, `/omi-workspace`, `/omi-resources`, `/omi-chat`, `/omi-issues`, `/omi-prs`, `/omi-changes`, `/omi-platform`, `/omi-pr`, `/omi-actions`, `/omi-subagents`, `/omi-sidebar`, `/omi-sidebar-settings` y `/omi-output` **sólo dentro de la maqueta**.

Un navegador o macOS pueden reservar atajos antes de entregarlos al HTML. Las acciones tienen alternativa por clic; el prototipo no modifica las preferencias del navegador, Herdr ni el sistema.

## Qué sigue siendo una aproximación

Esto **no es un emulador VT ni un screenshot del runtime**. La fuente real, el ancho de ciertos caracteres Unicode y los colores finales dependen del terminal. El HTML conserva un editor de una línea y una geometría simplificada; no reproduce toda la edición multilínea, selección, pegado ni autocompletado de Pi. Tampoco prueba streaming real, accesibilidad del terminal ni manejo de sesiones. El runtime sigue usando el renderer de Pi, no este HTML.

Los modales de detalle mantienen el marco simplificado existente, de hasta 76 columnas y desplazamiento con flechas. No se rediseñan las demás vistas ni se reproducen todos los anchos, colores por tema, scroll y componentes nativos del runtime. El HTML sólo representa el tema oscuro; una selección explícita de tema del runtime sigue controlando sus colores. La compactación de la lateral y la prioridad del pie son aproximaciones para revisar el contrato, no un renderer compartido.

Esta revisión **no incorpora capturas nuevas ni afirma una validación visual en Herdr**. Para comprobar paridad hay que comparar el mismo estado y número efectivo de columnas y filas. La grilla y los chequeos de JavaScript no sustituyen esa revisión visual.

Todos los datos de Git, issues, PRs, Actions, subagentes, versiones, modelos, capacidades, razonamiento, contexto, consumo, costo y recursos son **simulados**. Diffs, descripciones y salidas de tools son extractos inventados. Nada envía mensajes, llama a un modelo, ejecuta comandos, modifica el repo, crea worktrees, consulta servicios ni despliega.
