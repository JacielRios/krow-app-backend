# Pagos con tarjeta mediante Mercado Pago — prototipo del 2 de diciembre de 2026

> **Estado:** prototipo validado en **ambiente de prueba** para documentar la
> residencia (Figuras D.3 y D.4). **No forma parte del primer piloto.**
> Producción se regresó a la versión previa el mismo día y esta rama
> (`feat/mercadopago-pagos`) queda guardada para retomarla en el futuro.
> No está fusionada con `master` ni con `codex/integrar-panel-conductores`.

## 1. Qué se hizo y por qué

El reporte de residencia requería dos evidencias que el proyecto no tenía:

- **Figura D.3.** Operaciones de prueba aprobadas y rechazadas mediante Mercado Pago.
- **Figura D.4.** Verificación de webhook de Mercado Pago, consulta de orden y
  actualización idempotente de la transacción.

Un asesor (Ing. Aguilar) propuso el 25 de noviembre una integración con el SDK
`mercadopago`, la **Payments API** y retención (`capture: false`) de una tarifa
fija de $34 MXN. Se tomó la idea base (SDK oficial en NestJS, token en
variables de entorno, precio fijado en el servidor), pero se cambió lo
siguiente para que encajara con la arquitectura de KROW y con las figuras:

| Propuesta del asesor | Implementación final | Motivo |
|---|---|---|
| Payments API (`Payment.create`) | **Orders API** (`POST /v1/orders`) | La D.4 habla de "orden"; Mercado Pago recomienda Orders para Checkout API. |
| Sin webhook | Webhook con firma `x-signature` (HMAC-SHA256), consulta `GET /v1/orders/{id}` y deduplicación | Requisito de la D.4. |
| Endpoints sin sesión (`/payments/capture` abierto) | `SupabaseAuthGuard`; solo el pasajero dueño de la reserva paga | Cualquiera podía cobrar cualquier pago. |
| `payment_method_id: 'visa'` fijo | Método y tipo provienen del Card Payment Brick | Fallaban otras marcas y débito. |
| Monto 34 en código y sin persistencia | Monto de `krow_pilot.booking_prices`; tablas propias de pagos y eventos | El precio ya se fija al reservar (tarifa fija de la rama codex). |
| Correo desde el body | Correo del comprador ingresado en el Brick; usuario desde el token | En pruebas el pagador debe ser el comprador de prueba. |
| Captura al iniciar viaje | **Pendiente** (ver §7) | No lo pedían las figuras y agregaba riesgo. |

## 2. Arquitectura

```
App/Web (Card Payment Brick) ──token──▶ API NestJS (Railway) ──Orders API──▶ Mercado Pago
                                              │  ▲                               │
                                              │  └──── POST /v1/payments/webhook ◀┘ (firmado)
                                              ▼
                               Supabase Postgres (krow_pilot.*), LOGIN limitado del piloto
```

| Pieza | Ubicación | Responsabilidad |
|---|---|---|
| Migración | `supabase/migrations/20261202062536_mercadopago_card_payments.sql` | `krow_pilot.card_payments` (un intento por fila) y `krow_pilot.payment_events` (bitácora de webhooks con `dedupe_key` única). RLS; solo `krow_pilot_service`. |
| Dominio | `apps/api/src/modules/payments/domain` | Validación de firma con `WebhookSignatureValidator` del SDK; reglas monótonas de estado (`shouldApplyOrderUpdate`). |
| Infraestructura | `.../infrastructure/mercadopago.gateway.ts` | SDK `mercadopago@3.6.2`: `Order.create` (con `X-Idempotency-Key`) y `Order.get`. Recupera la orden de un HTTP 402. |
| Aplicación | `.../application/payments.service.ts` | Reglas de pago, webhook, transacción con `FOR UPDATE`, logs `[MercadoPago]`. |
| Presentación | `.../presentation/payments.controller.ts` | `GET/POST /v1/bookings/:bookingId/payments` (autenticado) y `POST /v1/payments/webhook` (público, firmado). |
| Configuración | `apps/api/src/shared/config/environment.ts`, `apps/api/.env.example` | `PAYMENTS_ENABLED` exige piloto y las tres variables de Mercado Pago. |
| Web | `apps/web/src/app/pagar/[bookingId]`, `apps/web/src/components/payments` | Página con `@mercadopago/sdk-react@1.2.0`, inicio de sesión de Supabase, resultado y tabla de operaciones. |
| Pruebas | `*.spec.ts` del módulo | 12 pruebas: firma, idempotencia, notificación duplicada, no regresión de estados. |

### Flujo

1. `GET /v1/bookings/:id/payments`: comprueba que la reserva es del usuario,
   que está `pending` o `confirmed` y devuelve monto, Public Key e historial.
2. El Brick tokeniza la tarjeta en el navegador (KROW nunca recibe el número).
3. `POST /v1/bookings/:id/payments` con `idempotencyKey`: se inserta la fila
   `pending` y se crea la orden en modo automático. Un rechazo llega como HTTP 402
   con la orden en `data`; se consulta y se guarda como `failed`.
4. Mercado Pago envía `type=order` al webhook. Se valida la firma (401 si no es
   válida), se registra el evento (si ya existe: "Notificación duplicada"), se
   responde 200 y después se consulta `GET /v1/orders/{id}` y se aplica el
   estado con bloqueo de fila. Una notificación repetida o atrasada no cambia nada.
5. Índice único parcial: una reserva no puede tener dos pagos `processed`.

## 3. Cuentas y recursos relacionados

Ningún secreto está en el repositorio. Las credenciales viven en los paneles indicados.

### Mercado Pago

| Recurso | Valor |
|---|---|
| Cuenta dueña del panel de desarrolladores | Cuenta personal de Carlos Eduardo (Carlos Ramos) |
| Aplicación | **Krow Pagos**, N.º `5095871394466718` |
| Producto | Checkout API → **API de Orders**, desarrollo propio, país México |
| Credenciales | Panel → Krow Pagos → *Credenciales de prueba* (Public Key y Access Token `APP_USR-…` del vendedor de prueba). **No se activaron credenciales de producción.** |
| Vendedor de prueba | User ID `3898260142` (usuario `TESTUSER4714007287595798625`). Contraseña y código en *Cuentas de prueba*. |
| Comprador de prueba | User ID `3898725334` (`test_user_7417847455…@testuser.com`). Contraseña en *Cuentas de prueba*. |
| Webhook (pestaña Prueba) | URL `https://krow-api-production.up.railway.app/v1/payments/webhook`, evento **Order (Mercado Pago)**. Firma secreta en *Configuración de webhooks*. |
| Credencial del asesor | Token `APP_USR-…3855573652` enviado por mensajería; **no se usó**. Conviene que el asesor lo regenere. |

### Railway

| Recurso | Valor |
|---|---|
| Cuenta / workspace | `krowteam64@gmail.com` · KROW's Projects |
| Proyecto | `krow-api-pilot` (`6662debb-cb31-44bc-a057-dcdf64927d71`) |
| Servicio / entorno | `krow-api` (`3092ac58-1684-4dbc-bdef-776c6dfb5980`) · `production` (`0d12e292-e100-41d3-8fc3-ba8350c1cc55`) |
| Despliegue con pagos | `697dbea6-c39a-4211-b180-c69c1299359d` (2 dic 2026, 07:07 h México), subido con `railway up` desde esta rama. Sus logs conservan la evidencia. |
| Estado actual | Reactivada la compilación previa `0b72f6ad-7b9a-4056-ac80-b3b93871fced` (19 nov 2026) como despliegue `51c9e4fa-70ef-4db2-8772-c367c85b8577`. Esa versión no contiene el módulo de pagos. |
| Variables que quedaron | `PAYMENTS_ENABLED=false`, `MERCADOPAGO_PUBLIC_KEY`, `MERCADOPAGO_ACCESS_TOKEN`, `MERCADOPAGO_WEBHOOK_SECRET` (de prueba; la versión actual las ignora). Pueden borrarse desde *Variables* si no se retomará pronto. |
| CORS | `CORS_ORIGINS` ya incluía `http://localhost:3001`; no se modificó. |

### Supabase

| Recurso | Valor |
|---|---|
| Proyecto | `krow-backend` (`yyjbqzsokxpzhevpanyq`), único proyecto (producción) |
| Migración aplicada | Versión `20261202062536`, nombre `mercadopago_card_payments` |
| Objetos | `krow_pilot.card_payments`, `krow_pilot.payment_events`, índices y políticas `pilot_service_access` |
| Datos | Registros de las evidencias (ver §4). Se conservan como respaldo del reporte. |
| Desfase | Esa migración **solo existe en esta rama**. `master` y `codex/...` no la tienen, igual que ya ocurría con otras (ver auditoría del 1 de diciembre). Al fusionar, no volver a aplicarla. |

## 4. Evidencias obtenidas (2 de diciembre de 2026)

Reserva usada: `566d0b27-8b5f-48f9-97d0-b3eb52b1a5c4` (pasajero de pruebas del
equipo, viaje ITNL → Av. Eloy Cavazos, 2 dic 16:30, $34.00 MXN).

| Hora (MX) | Order | Titular | Resultado |
|---|---|---|---|
| 09:19 | `123456` (simulación del panel) | — | Firma válida; la orden no existe → `outcome=error` (esperado) |
| 09:34 | `ORDTST01M8VP92VFWJN3BYAG1QBJTCA1` | OTHE | HTTP 402 → `failed / rejected_by_issuer` |
| 09:35 | `ORDTST01M8VPB4TZ91S81QDSR1J1B2DB` | rechazo | HTTP 402 → `failed / rejected_by_issuer` |
| 09:36 | `ORDTST01M8VPDC35DBYQ884STN5XZNXM` | APRO | `processed / accredited` |

Cada orden real recibió su webhook `order.failed` u `order.processed` con
firma válida, se consultó con `GET /v1/orders/{id}` y la transacción quedó
**sin cambios (actualización idempotente)**, porque la API ya había guardado
el estado final. Mercado Pago no devolvió el campo `version` de la orden
(`order_version` nulo); las reglas no dependen de él.

Consultas usadas en las capturas:

```sql
select created_at, mp_order_id, payment_method_id, amount_cents/100.0 as monto_mxn,
       status, status_detail, last_source
from krow_pilot.card_payments order by created_at;

select e.received_at, e.request_id, e.action, e.mp_order_id, e.outcome,
       e.order_status, p.status as estado_transaccion, p.updated_at
from krow_pilot.payment_events e
left join krow_pilot.card_payments p on p.mp_order_id = e.mp_order_id
order by e.received_at;
```

## 5. Cómo volver a levantarlo para una demostración

1. Railway, en *Variables*: `PAYMENTS_ENABLED=true` (las otras tres ya existen).
2. Desde esta rama: `npm ci` y luego
   `railway up --service 3092ac58-1684-4dbc-bdef-776c6dfb5980 --environment 0d12e292-e100-41d3-8fc3-ba8350c1cc55`.
   Esto reemplaza la API del piloto: solo hacerlo fuera de horario de uso o
   después de fusionar esta rama con la versión vigente.
3. `apps/web/.env.local` con `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SUPABASE_URL`
   y `NEXT_PUBLIC_SUPABASE_ANON_KEY`, y luego `npm run dev:web`.
4. Crear una reserva desde la app y abrir `http://localhost:3001/pagar/<bookingId>`.
5. Tarjetas de México (vencimiento 11/30, CVV 123): Visa `4075 5957 1648 3764`,
   Mastercard `5474 9254 3267 0366`, Visa débito `4189 1412 2126 7633`.
   Titular `APRO` aprueba, `OTHE`, `FUND` o `SECU` rechazan. Email: el del
   comprador de prueba.
6. Al terminar, reactivar el despliegue vigente del piloto y poner
   `PAYMENTS_ENABLED=false`.

## 6. Cómo deshacerlo por completo (si se descarta la funcionalidad)

- Railway: borrar las variables `MERCADOPAGO_*` y `PAYMENTS_ENABLED`.
- Mercado Pago: borrar la URL de webhook o la aplicación Krow Pagos.
- Supabase, solo después de respaldar las evidencias:
  `drop table krow_pilot.payment_events; drop table krow_pilot.card_payments;`
  y documentar la eliminación con otra migración.

## 7. Plan para integrarlo al producto

1. **Base de código.** Rebasar esta rama sobre la rama principal vigente
   cuando `codex/integrar-panel-conductores` se fusione. Conflictos esperables:
   `app.module.ts`, `environment.ts`, `package.json` y `package-lock.json`.
2. **Migración.** Ya aplicada en Supabase: agregarla al ledger
   (`docs/migration-ledger-*.json`) en vez de volver a ejecutarla.
3. **Decisiones de negocio previas:**
   - Cuenta de cobro: hoy la aplicación está en una cuenta personal. Para
     producción debe ser una cuenta de la organización KROW.
   - Destino del dinero: con Checkout API el cobro llega a la cuenta de KROW.
     Pagar a los conductores requiere dispersión propia o **Mercado Pago
     Marketplace** (OAuth de cada conductor y `marketplace_fee`).
   - Convivencia con el efectivo (`krow_pilot.cash`): marcar la reserva como
     pagada con tarjeta o en efectivo, nunca ambas.
4. **Retención y captura.** Cambiar a `processing_mode: manual` (autorizar al
   reservar, capturar con `POST /v1/orders/{id}/capture` al iniciar el viaje,
   cancelar con `/cancel` si la reserva se rechaza o se cancela). Validar
   primero que la cuenta mexicana permita autorización y captura.
5. **App móvil.** Abrir el checkout en un navegador dentro de la app (Custom
   Tabs o `ASWebAuthenticationSession`) o en un WebView, pasando la sesión de
   forma segura, y volver a la app con un enlace profundo. Mostrar el estado
   en *Tu reserva* (hoy dice "Efectivo").
6. **Producción.** Activar credenciales productivas en la cuenta de la
   organización, configurar el webhook en la pestaña *Producción*, completar
   la revisión de calidad de Mercado Pago, aviso de privacidad, términos de
   pago, reembolsos y contracargos.
7. **Endurecimiento.** Límite de peticiones al webhook, tolerancia de `ts`,
   alertas por `outcome=error`, conciliación diaria con `GET /v1/orders` y
   pruebas de integración con Postgres real (`TEST_PILOT_DATABASE_URL`).
