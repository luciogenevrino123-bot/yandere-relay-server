# Yandere Hide & Seek — Servidor Relay Global (6 caracteres)

Servidor relay liviano en Node.js **sin dependencias externas** (`server.js`), listo para desplegar en pocos minutos y permitir que dos jugadores en distintos países o redes (Wi-Fi o 4G/5G) creen una sala y se unan usando **solo un código de 6 caracteres**, sin abrir puertos ni usar VPN.

## Qué transporte usa cada plataforma

Este juego está hecho en **Unity 2018.4.4f1 (Android Mono)**. El cliente del APK soporta los dos transportes automáticamente según lo que pegues en el botón **`SERVER` / `SERVIDOR`** del lobby:

| Qué pegás en `SERVER` | Transporte usado | Ideal para |
|---|---|---|
| *(vacío)* | Red local Wi-Fi / Hotspot (UDP + TCP LAN) | Jugar juntos sin servidor ni internet |
| `mi-app.fly.dev:7777` | **TCP directo (`TcpClient`)** | **Recomendado.** Latencia mínima y sin problemas de TLS viejo en Mono |
| `https://mi-app.onrender.com` | **HTTPS REST (`/api/*`) vía `UnityWebRequest`** | **Gratis sin tarjeta (Render Free).** Usa el stack TLS nativo de Android |

---

## Opción 1 (Recomendada por menor latencia): Fly.io (TCP + HTTPS)

Fly.io sí permite puertos TCP públicos (`7777`), ideal para tiempo real con Unity 2018.4.

> **Plan gratuito / límites reales de Fly.io (verificado en nov/dic 2026):**
> - Sin tarjeta: USD $1 de crédito por 7 días.
> - Con tarjeta verificada: Plan Free con USD $5/mes de uso (alcanza para 1 máquina `shared-cpu-1x` encendida todo el mes sin dormirse). Si superás los USD $5, pasa a Pay As You Go (no se apaga solo).

Pasos:
1. Instalá `flyctl` y logueate: `fly auth login`
2. Entrá a esta carpeta (`yandere-relay-server/`).
3. Cambiá `app = "yandere-hide-seek-relay"` en `fly.toml` por un nombre único (ej. `yandere-relay-tunombre`). La región `gru` es São Paulo (muy buena latencia para Argentina/Sudamérica).
4. Creá y desplegá:
   ```bash
   fly launch --no-deploy --copy-config
   fly deploy
   ```
5. Revisá que responda:
   `https://<tu-app>.fly.dev/health`
6. En el APK (en ambos celulares), tocá **`SERVER`** / **`SERVIDOR`** y pegá:
   `<tu-app>.fly.dev:7777`
   *(Si preferís usar HTTPS en vez de TCP, también podés pegar `https://<tu-app>.fly.dev`)*

---

## Opción 2 (Gratis sin tarjeta): Render Free (HTTPS vía `UnityWebRequest`)

Render Free **no** abre puertos TCP crudos, por eso `render.yaml` desactiva TCP (`ENABLE_TCP=0`) y deja activo el relay HTTP/HTTPS (`/api/create`, `/api/join`, `/api/sync`, `/api/leave`), que el APK consume usando `UnityWebRequest` (stack TLS nativo de Android).

> **Límites reales de Render Free (verificado en dic 2026):**
> - **750 horas/mes** gratis por workspace.
> - El servicio **se duerme tras 15 minutos sin tráfico** y tarda **~1 minuto** en despertarse en el primer intento.
> - Si creás una sala y ves timeout la primera vez después de mucho rato, esperá 1 minuto y volvé a tocar **`CREATE ROOM`**.

Pasos:
1. Subí los archivos de esta carpeta a un repo de GitHub (público o privado).
2. En [render.com](https://render.com), tocá **New → Web Service**, conectá el repo y elegí el plan **Free** (o usá **Blueprint** para leer `render.yaml`).
3. Cuando termine el deploy, probá `https://<tu-servicio>.onrender.com/health` en el navegador (debe responder `{"status":"ok",...}`).
4. En el APK (en ambos celulares), tocá **`SERVER`** / **`SERVIDOR`** y pegá:
   `https://<tu-servicio>.onrender.com`

---

## Opción 3: VPS propio / Docker / PC local

```bash
docker build -t yandere-relay .
docker run -d -p 8080:8080 -p 7777:7777 --name yandere-relay yandere-relay
```

O directo con Node.js (>= 18):
```bash
node server.js
```

Para probar en la misma PC con dos clientes locales:
- TCP: `127.0.0.1:7777`
- HTTP: `http://127.0.0.1:8080`

## Fijar tu servidor por defecto en el APK

El APK generado no trae ninguna URL fija ni temporal. Cada jugador puede pegar la dirección en **`SERVER`** (se guarda en `PlayerPrefs`), y una vez que tengas tu URL/host definitivo también se puede recompilar el APK con esa dirección precargada para que ni siquiera haya que escribirla.
