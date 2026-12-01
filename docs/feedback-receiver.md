# Receptor de feedback automático

El cliente no tiene un origen oficial configurado. El manejador de esta entrega se prueba con puertos simulados: **no despliega un servicio ni habilita envíos reales**. No hay dirección alternativa ni fallback a `gh` personal.

## Contrato v1

- `POST /v1/feedback` por HTTPS, en el único origen oficial incorporado al cliente. Sin query, redirecciones, cookies ni credenciales del usuario.
- `Content-Type: text/plain; charset=utf-8`. El cuerpo es exactamente `commands`, `editing` o `search`. El límite es de 16 bytes, también para un cuerpo recibido en partes. No se aceptan título, cuerpo del issue, repo, atributos del usuario ni contexto de la sesión.
- `201` con el mismo tipo de contenido y la URL exacta `https://github.com/chichex/omi-code/issues/<número>` si la escritura se confirmó. Los rechazos, fallos y respuestas ambiguas no se reintentan. Una reserva consumida no se devuelve.
- El receptor compone el título y el cuerpo a partir de plantillas fijas, sólo al confirmar la reserva. El permiso de publicación corresponde al servicio, no a la persona que usa OMI Code.
- El receptor deja de esperar tras 8 s. Los puertos deben respetar la cancelación antes de iniciar efectos; si una escritura ya salió, el plazo no garantiza que GitHub la descarte. Una respuesta tardía no autoriza un reintento.

## Antes de habilitarlo

1. Verificar la titularidad del origen, TLS y que sólo el endpoint definido llegue al manejador. Aplicar protección antiabuso y límites de concurrencia en el ingreso. No guardar IP, encabezados, payloads crudos ni identificadores de usuario en el servicio o sus logs. La conexión de red sí expone metadatos al proveedor de infraestructura: revisar también su configuración y retención.
2. Conectar un control de admisión y una reserva compartida, persistente y atómica entre réplicas. Debe imponer un tope global y deduplicación por categoría sin confiar en las cuotas locales ni en encabezados elegidos por el cliente. Error, denegación o puerto ausente impiden la escritura.
3. Verificar una identidad de servicio de mínimo privilegio que **imponga al escribir** el repositorio `chichex/omi-code` (`R_kgDOVklDQA`) y que el destino sea público. Un preflight separado con el ID o la visibilidad, y comprobar la URL después, no son esa garantía. No conectar el publicador hasta contar con un mecanismo que haga cumplir ambas propiedades. Las pruebas con puertos falsos no acreditan esos permisos.
4. Incorporar el origen oficial al producto sólo después de verificar lo anterior. No leerlo del workspace, de la sesión ni del entorno. Verificar opt-in, revocación, cuota, errores y ausencia de datos sensibles con receptores simulados; no crear issues reales desde las pruebas.

El registro local también falla cerrado: una cuota agotada, un registro ilegible o un lock abandonado descartan el intento sin interrumpir la sesión. El estado de consentimiento no distingue esos casos; OMI no retira locks automáticamente.
