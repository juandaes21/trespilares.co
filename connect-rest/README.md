# Tres Pilares Connect — REST (prueba de concepto)

Servicio aislado de solo lectura. Sin PostgreSQL, sin OpenAI API, sin escrituras en Sheets ni envíos. El CRM comercial sigue siendo el Google Sheets existente. No utilizar esta rama como fuente de los servicios existentes.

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
