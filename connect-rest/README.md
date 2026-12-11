# Tres Pilares Connect — REST (prueba de concepto)

Servicio aislado de lectura y preparación comercial con modo piloto de envío individual, desactivado por defecto. Sin PostgreSQL, sin OpenAI API ni escrituras en Sheets. El CRM comercial sigue siendo el Google Sheets existente. No utilizar esta rama como fuente de los servicios existentes.

## Configuración segura

- `CONNECT_API_TOKEN`: secreto aleatorio independiente, mínimo 32 caracteres. Introducir solo en Railway Variables y en la configuración segura del cliente.
- `GTM_API_KEY`: clave REST de GTM API (Bearer) limitada exclusivamente a la cuenta LinkedIn de Juan David y permisos de lectura. No utilizar la clave del Cloud Browser. No guardar en GitHub ni Sheets.
- `GTM_ACCOUNT_SID`: SID de la cuenta propia (`ln_ac_...`); obligatorio para consultar contactos y conversaciones. Primero consultar /v1/account con una clave limitada a una cuenta para descubrirlo.

## API

GET /health es público y no revela configuración. Todas las rutas /v1 requieren Authorization: Bearer <CONNECT_API_TOKEN>.

- GET /v1/account: consulta de cuenta documentada y limitada a una cuenta.
- GET /v1/connections: cinco filas de conexiones (campo connected_at por validar con el contrato real).
- GET /v1/conversations: cinco hilos por última actividad, mensajería regular.
- GET /v1/messages?conversation_sid=ln_cv_...: cinco mensajes recientes de un hilo.

Las búsquedas usan rutas REST documentadas y filtros por cuenta; los esquemas particulares, campos, orden y respuesta deben contrastarse con llamadas autenticadas antes de considerarlos operativos. Si el proveedor devuelve filas sin el SID de cuenta, se bloquea la respuesta. Datos de la copia sincronizada de GTM, no necesariamente tiempo real. No hay ruta genérica de proxy ni operaciones de envío. La prueba con fixtures no valida la cuenta real.

## Pruebas y despliegue

Node 20+: cd connect-rest && npm test && npm start. Docker desde la raíz del repositorio: docker build -f connect-rest/Dockerfile .

Crear un servicio separado en Railway desde feat/tres-pilares-connect-rest, Dockerfile connect-rest/Dockerfile; no modificar los servicios existentes. Configurar secretos antes de exponer el acceso privado. Un eventual GPT Action o MCP propio requiere comprobar que ChatGPT admite y ejecuta la conexión; un REST funcional por sí solo no habilita herramientas en este chat.

Documentación de GTM: https://docs.gtm-api.com/quickstart, https://docs.gtm-api.com/authentication, https://docs.gtm-api.com/concepts/pagination-and-filtering, https://docs.gtm-api.com/kb/inbox-and-message-sync. LinkedIn puede restringir automatización externa; no implementar envíos sin aprobación humana y validación de condiciones.

## v0.2 — preparación y aprobación comercial (sin envío)
- POST /v1/outreach/preview: JSON {kind:"invitation"|"message",profile_url,text,member_id?}. Valida cuenta, destinatario y texto; detecta coincidencias en las cinco conexiones más recientes únicamente. No certifica ausencia de duplicados ni consulta invitaciones pendientes. El operador debe revisar ambas cosas en LinkedIn.
- POST /v1/outreach/approve: JSON {approval_token,approve:true,confirmed_manual_duplicate_check:true}. El token firmado dura diez minutos y vincula destinatario, texto y cuenta. No es una autorización de envío ni un registro persistente; puede reutilizarse durante su vigencia porque no ejecuta efectos externos. No compartirlo.
- La respuesta reviewed_manual_send_required indica un borrador revisado, NO un mensaje enviado. Registrar fecha real en CRM solo tras verificación del envío en LinkedIn.
- El límite de 200 caracteres de invitación y 2000 de mensaje son límites internos conservadores, no permisos de LinkedIn. No hay envío masivo ni reintentos de envío.
- GTM documenta POST /api/linkedin-connection-requests/send y POST /api/linkedin-messages/send, pero declara uso de navegador de terceros. LinkedIn exige autorización para automatizar contactos y mensajes: https://www.linkedin.com/legal/user-agreement (8.2). No hay llamadas a estos endpoints. Para habilitar envíos se requiere verificar autorización específica de LinkedIn y permisos, además de idempotencia persistente, control de pendientes, cuotas, auditoría y aprobación por acción. No usar el token de aprobación como prueba de autorización del proveedor.
- El servicio Railway debe quedar fijado al commit de esta rama que pasó las pruebas para evitar reconstruir accidentalmente main. 

## v0.2.1 — consultas de invitaciones pendientes
- GET /v1/invitations/pending devuelve hasta cinco solicitudes salientes pendientes de la copia almacenada, ordenadas por sent_at. Parámetro opcional member_id (identificador numérico exacto). El filtro de pendientes es removal_kind IS NULL. No sincroniza ni envía.
- GET /v1/outreach/member-check?member_id=123 verifica coincidencias almacenadas para ese identificador exacto tanto en conexiones como solicitudes pendientes. Nunca afirma ausencia de duplicados en vivo.
- La preparación y aprobación de invitaciones con member_id bloquean coincidencias almacenadas. Sin member_id se mantiene la comprobación parcial anterior; en ambos casos se exige revisión manual en LinkedIn. No se confía en que una consulta sin resultados signifique permiso de envío.
- Contratos de referencia: https://docs.gtm-api.com/api-reference/linkedin/linkedin_connection_requests/search-connection-requests ; https://docs.gtm-api.com/api-reference/linkedin/linkedin_connection_requests/send-connection-request ; https://docs.gtm-api.com/api-reference/linkedin/linkedin_messages/send-linkedin-message .
- El proveedor documenta idempotencia mediante client_reference y estados inciertos que requieren reconciliación, no reintento con una clave nueva. Para una futura integración autorizada habrá que guardar la referencia y el resultado de forma duradera, verificar los permisos y la identidad del destinatario, y probar el envío con aprobación individual. El envío permanece bloqueado: https://www.linkedin.com/legal/user-agreement .

## v0.3.0 — piloto individual de envío (desactivado por defecto)
- POST /v1/outreach/preview entrega pilot_fingerprint: SHA-256 de la cuenta y el borrador normalizado. Para una invitación se requieren member_id numérico y profile_id de LinkedIn (identificador opaco del destinatario, no la URL); para mensajes a una conexión existente se requiere member_id.
- Para activar exclusivamente una acción revisada, establecer CONNECT_ENABLE_OUTBOUND=true y CONNECT_PILOT_FINGERPRINT con la huella exacta del borrador. Sin ambos valores válidos no se permiten envíos. No compartir credenciales ni tokens de aprobación.
- POST /v1/outreach/execute recibe JSON {approval_token,approve:true,confirmed_manual_duplicate_check:true,confirmed_exact_recipient_and_text:true,confirmed_recipient_consent:true}. El token debe estar vigente. Se exige haber comprobado en LinkedIn la identidad, los pendientes y el consentimiento del destinatario de prueba. El mensaje solo se habilita si hay conexión almacenada; la invitación se bloquea si ya hay conexión o pendiente almacenados.
- No hay campañas, envíos múltiples ni reintentos automáticos. Un intento consume el piloto en el proceso incluso ante error o límite. El client_reference determinista se conserva entre reinicios para la misma acción; la protección local no es persistente, por lo que tras reinicio se debe reconciliar manualmente, desactivar el piloto y nunca reenviar un resultado incierto. No usar nueva referencia para el mismo envío. La idempotencia real del proveedor y el contrato de respuestas aún requieren validación real.
- provider_confirmed exige SID, fecha, referencia y coincidencia de cuenta y destinatario; incluso entonces verificar en LinkedIn antes de registrar el CRM. Los resultados inciertos no se registran como enviados. Los límites de GTM y LinkedIn se respetan; no existe mecanismo de evasión.
- Fuente para invitaciones: https://github.com/gtm-api/linkedin-api-examples/blob/master/examples/typescript/04-send-connection-request.ts ; para mensajes: https://docs.gtm-api.com/api-reference/linkedin/linkedin_messages/send-linkedin-message . El contrato detallado actual de invitaciones no pudo consultarse; el ejemplo usa profile_id y note. Las pruebas locales usan respuestas simuladas.
- Las versiones anteriores no enviaban. La decisión de habilitar un piloto no equivale a autorización de LinkedIn; el uso de servicios externos puede infringir sus términos y provocar restricciones. El operador debe evaluar cumplimiento aplicable. No activar sin identificar un contacto que consienta la prueba y revisar la acción exacta.

## v0.3.1 — mensaje individual por URL
- Para kind=message, profile_url es suficiente; member_id es opcional. Con member_id se conserva el control anterior. Sin member_id, se envía public_identifier (URL canónica) a la ruta regular de mensajes, que resuelve el perfil y aplica el control de conexión de primer grado de GTM. No hay InMail ni alternativa automática.
- Se mantiene la huella de aprobación individual, el consentimiento explícito y la referencia determinista por destinatario y texto. La respuesta con destinatario resuelto por GTM requiere verificar el hilo en LinkedIn. No se registra en el CRM automáticamente.
- Contrato: https://docs.gtm-api.com/api-reference/linkedin/linkedin_messages/send-linkedin-message . Los tests son simulados; el envío real requiere credenciales y confirmación del proveedor.

## Aprobación individual desde el chat

En la versión 0.4.0 el Site privado puede autorizar una invitación revisada sin cambiar la configuración por contacto. El Site y Railway comparten el secreto independiente `CONNECT_CHAT_APPROVAL_KEY` (32 bytes aleatorios en hexadecimal). El Site exige el correo verificado de `CONNECT_CHAT_OWNER_EMAIL`. Railway requiere la cuenta activa configurada, `CONNECT_ENABLE_OUTBOUND=true` y el volumen de auditoría. Los mensajes mantienen el piloto individual existente.

El titular revisa el perfil y la nota, confirma el consentimiento del destinatario y la comprobación en LinkedIn de conexión e invitación pendiente, y autoriza ese envío en una sola respuesta. La referencia caduca a los diez minutos. Una modificación requiere otra vista previa y aprobación. Se registra la autorización vinculada al contenido antes de llamar al proveedor. Un resultado incierto o un límite de cuota conserva el bloqueo de invitaciones en el volumen. Para conciliar, revisar la referencia del bloqueo, el registro de resultado y LinkedIn antes de liberar manualmente el bloqueo de la cuenta. Conservar las reservas por destinatario.


## v0.4.1 — Identidad de conversaciones y conciliación de auditoría

- POST /v1/outreach/resolve verifica conversaciones directas en la cuenta vinculada por conversation_sid, member_id o el identificador opaco profile_id (ln_id de GTM). Los identificadores combinados deben corresponder a un único hilo. No usa nombres como claves. Un enlace público se coteja con el registro de conexión cuando se envía junto con otro identificador; un enlace solo requiere revisión humana. Chats de grupo y coincidencias incompletas permanecen bloqueados.
- La vista previa de un mensaje por hilo puede tener profile_url nulo. Se firma el mismo hilo, miembro y texto que se verifica de nuevo en la ejecución. El proveedor recibe el SID del hilo; su resultado debe coincidir con hilo, texto y miembro antes de marcar envío confirmado. Si se indica follow_up_after, el último mensaje almacenado debe seguir siendo la salida revisada y el proveedor recibe stop_if_replied_after. No sustituye verificar la conversación en LinkedIn.
- La autorización de mensajes sigue siendo el piloto individual por huella exacta; no se reutiliza la autorización de invitaciones. La cola es del Site, no un endpoint de campañas. El backend conserva las reservas persistentes y no reintenta resultados inciertos.
- GET /v1/outreach/status?client_reference=tp-… consulta solo registros de esta versión vinculados a la cuenta, sin escribir ni consultar LinkedIn. Un resultado no encontrado no autoriza repetir una acción.


## v0.4.2 — Aprobación de mensajes de hilo desde la bandeja privada

El canal `owner_site_thread` se anuncia por borrador únicamente para un hilo directo resuelto, miembro exacto y conexión almacenada sin invitación pendiente. Usa el interruptor general y el secreto de aprobación existente. Una vista previa no es un envío. El Site solo construye el comprobante de este canal tras recuperar un paquete emitido por su bandeja autenticada, con aprobación específica de titular, texto y destinatario, consentimiento y verificación de duplicados. La firma usa un dominio separado (`owner-site-thread-v1`), ligado al actor y al token exacto; los comprobantes de invitación no sirven aquí. El Site no crea ese comprobante desde la herramienta de envío individual.

Railway revalida cuenta, miembro, hilo, estado y, si aplica, seguimiento. Mantiene reservas persistentes, verificación de la respuesta del proveedor y el mismo bloqueo por cuenta cuando el resultado es incierto. Mensajes por URL sin hilo y clientes anteriores conservan el piloto por huella. No se añaden secretos ni servicios. No habilita envíos en el proceso de publicar o probar.
