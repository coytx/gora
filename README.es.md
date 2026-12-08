<h1 align="center"><img src="docs/assets/golem-hero.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Orquestador autoalojado para agentes de programación con IA.</b><br>
Una petición se convierte en un plan. Claude Code, Codex, Kimi y modelos locales lo ejecutan en paralelo en tu servidor. Respondes a sus preguntas desde el móvil y deshaces lo que no te guste.</p>

<p align="center">
  <a href="https://github.com/coytx/gora/releases"><img alt="Release" src="https://img.shields.io/github/v/release/coytx/gora?include_prereleases"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
</p>

<p align="center">
  <a href="README.md">English</a> &middot;
  <a href="README.ru.md">Русский</a> &middot;
  <a href="README.de.md">Deutsch</a> &middot;
  <a href="README.fr.md">Français</a> &middot;
  <b>Español</b> &middot;
  <a href="README.it.md">Italiano</a> &middot;
  <a href="README.pt.md">Português</a> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>El inglés es la versión de referencia; las traducciones pueden ir con retraso.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Se escribe una petición, aparecen cinco tareas, se abre la pregunta de un agente, se muestra la tarjeta de resultado" width="100%">
</p>

Gora es una aplicación de código abierto para escritorio, web y Android, respaldada por un servidor que tú mismo ejecutas. Describes un objetivo en el chat; un planificador lo divide en hasta 50 tareas con dependencias; cada tarea se ejecuta como un agente propio en su propia rama de git, 8 a la vez por defecto.

- **Tus suscripciones, cualquier proveedor.** Planes de Claude, ChatGPT y Kimi, claves de API y modelos locales juntos. Cuando uno llega a su límite, la tarea continúa en el siguiente motor según tu orden.
- **Los agentes preguntan, tú decides.** Una pregunta llega como tarjeta al móvil o a Telegram. El trabajo terminado se aplica, con Deshacer en un clic.
- **Nada sale de tu servidor.** Sin analítica, sin informes de errores, sin backend alojado por otros. Código, archivos y tokens quedan en un solo directorio que tú respaldas.

**Estado:** 0.0.x, usado a diario por sus autores, esperen asperezas. No hay app para iPhone; las compilaciones no están firmadas.

## Inicio rápido

Necesitas una máquina Linux con SSH (un VPS o un servidor casero) y al menos una de estas cosas: una suscripción de Claude, ChatGPT o Kimi, una clave de API o un modelo local.

1. **Instala la aplicación.** Descárgala para macOS, Windows o Linux desde [Releases](https://github.com/coytx/gora/releases). Las compilaciones no están firmadas: en macOS, clic derecho y Abrir (o `xattr -dr com.apple.quarantine /Applications/Gora.app`); en Windows, Más información y Ejecutar de todas formas. Cada release incluye `SHA256SUMS`.
2. **Instala el servidor.** En la app, conéctate por SSH a tu máquina Linux. Gora la comprueba, instala Docker si falta, descarga `ghcr.io/coytx/gora-server`, lo inicia y lo vincula, mostrando cada paso ([detalles](deploy/installer/README.md)).
3. **Conecta un motor y envía una petición.** Inicia sesión en un proveedor o añade una clave, abre un proyecto y escribe lo que quieres construir.

<details>
<summary>Servidor a mano (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.115 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

El servidor escucha solo en `127.0.0.1:4820`. Accede mediante un túnel SSH (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard o Tailscale, o un proxy inverso con TLS. Nunca expongas el puerto 4820 directamente.
</details>

<details>
<summary>Compilar la app de escritorio desde el código fuente</summary>

Requiere Node.js 22+ con npm, Python 3 (con `setuptools` en Python 3.12+) y una cadena de herramientas C/C++. En macOS: Xcode Command Line Tools con la licencia aceptada.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # opcional: binario de Claude Code, solo para el modo agente de Claude
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, luego `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Por HTTPS se instala como aplicación ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** está previsto un APK ya compilado para el **2026-12-12**. Hasta entonces, compílalo desde [android/](android/README.md) (`npm ci`, `npm run build:apk`) y vincúlalo con el código QR de la app de escritorio.
- **Telegram:** crea un bot con @BotFather, pega el token en los ajustes y vincula con un código de un solo uso. Roles y comandos: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funciones

### Una petición, muchos agentes a la vez

El planificador escribe tareas con dependencias; las independientes arrancan juntas y las que tocan los mismos archivos esperan entre sí. Cada tarea tiene su propia rama de git y worktree, y su propio motor: Claude Code, Codex, Kimi, otro agente ACP, un endpoint compatible con OpenAI o un modelo local.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Se envía una petición, las tareas aparecen una tras otra, un clic abre los pasos en vivo de una tarea de Codex" width="100%">

### Las preguntas llegan a tu móvil

Un agente que necesita una decisión pregunta y espera. La pregunta aparece en el móvil como una tarjeta con botones de respuesta, así el trabajo no se detiene hasta que vuelvas al escritorio.

<img src="docs/assets/readme/gif-phone.gif" alt="El móvil muestra dos tareas a la espera de una decisión; al tocar Responder se abre el chat" width="100%">

### Un mapa de tu código, dibujado a partir del código

Gora analiza el proyecto y dibuja endpoints, servicios y tablas, quién llama a quién, con diagramas de secuencia. Hay extractores para Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy y Zod. Los agentes leen el mismo mapa.

<img src="docs/assets/readme/gif-structure.gif" alt="El mapa del código, la cuadrícula de procesos y un diagrama de secuencia del flujo Orders" width="100%">

### Vista previa y revisión junto al chat

Ejecuta el servidor de desarrollo junto al chat, compruébalo en tamaños de móvil, tableta y portátil, elige un elemento y pide a un agente que lo cambie. El trabajo terminado se aplica; el diff está ahí si quieres leerlo, y Deshacer lo revierte.

<img src="docs/assets/readme/gif-preview.gif" alt="El panel de vista previa en tamaños Auto, Phone, Tablet y Laptop" width="100%">

### Automatizaciones

Ejecuta un prompt según un horario o ante un evento, por ejemplo un nuevo commit en la rama principal.

<img src="docs/assets/readme/gif-automations.gif" alt="El diálogo «Nueva automatización»; el disparador cambia de horario a evento" width="100%">

## También incluye

- **Límites en un solo lugar.** La barra de límites muestra todas tus suscripciones juntas; cuando una se llena, la tarea pasa al siguiente motor.
- **Lienzo de diseño.** Los agentes dibujan pantallas, importan desde Figma mediante un plugin y las comparan con un perfil de marca.
- **Telegram.** Habla con los agentes y responde a sus preguntas con botones. Con Telegram Business el bot atiende a clientes y te envía tarjetas de leads ([docs](docs/telegram-bot.md)).
- **Agente en tu Mac (solo macOS).** Archivos, terminal, apps y pantalla, cada uno un permiso aparte que tú concedes, cada acción registrada, Stop en cualquier momento.
- **Plugins y MCP.** Paquetes de skills y servidores MCP; añade tus propios servidores, skills y comandos slash.
- **Espacio de trabajo.** Calendario, finanzas, personas, notas, tableros, memoria compartida entre agentes, una bóveda cifrada y un disco de archivos.
- **Y más:** modo plan y subagentes, terminal integrada y visor de archivos, dictado por voz, una herramienta de línea de comandos `gora` para los agentes del servidor, Studio para imágenes, vídeo y sonido.
- **12 idiomas de interfaz.** Ruso, inglés, alemán, francés, español, italiano, portugués, polaco, neerlandés, ucraniano, checo, sueco. El cliente web se instala como app; Android se vincula con código QR.

| Motor | Se conecta mediante |
|---|---|
| Claude Code | suscripción o clave de API |
| Codex | suscripción de ChatGPT o clave de API |
| Kimi | suscripción o clave de API |
| Cursor, OpenCode, Qwen | su propia CLI |
| Cualquier endpoint compatible con OpenAI, modelos locales | tu URL y tu clave |
| Agentes ACP propios | un comando que tú configuras |

## Cómo funciona

`petición → plan (≤ 50 tareas, dependencias) → agentes en paralelo (rama propia cada uno) → preguntas para ti → aplicar → Deshacer`

```
  Desktop (Electron)      Web (PWA)        Android
           \                 |                /
            +--- tRPC over SSH tunnel / VPN / TLS ---+
                             |
                   Gora server (Node, SQLite)
            profiles, files, runs, tokens, vault
              /              |               \
      agent engines     git worktrees     optional sidecars
   Claude Code, Codex,  one per task      voice, local models,
   Kimi, ACP agents,                      Telegram bot
   OpenAI-compatible,
   local models
```

El servidor planifica, lanza agentes, mantiene sus ejecuciones mientras tu portátil duerme y guarda todo en un único directorio de perfil (base de datos SQLite, archivos, bóveda, registros de ejecución) que respaldas como cualquier base de datos. Las suscripciones funcionan con la herramienta oficial de cada proveedor y tu propio inicio de sesión; las credenciales se quedan en tu servidor.

## ¿Es Gora para ti?

**Sí, si** pagas más de una suscripción de IA, quieres que los agentes trabajen con el portátil cerrado y quieres el código y los tokens en tu propia máquina.

**Todavía no, si quieres:**

- un editor con autocompletado de IA (Gora no lo tiene; úsalo junto a tu IDE);
- agentes en la nube de otro sin alojar nada (necesitas un servidor);
- una app para iPhone (solo hay cliente web);
- instaladores firmados (en la hoja de ruta).

Gora solo habla con los servicios que tú configuras: proveedores de agentes y endpoints de modelos con tus propias claves, tu servidor y, si lo activas, CDN públicas opcionales. La IA toca tu ordenador solo mediante las herramientas que concedes.

## Hoja de ruta

| Cuándo | Qué |
|---|---|
| Antes del 2026-12-12 | APK de Android ya compilado en Releases |
| Después | Compilaciones de macOS firmadas y notarizadas; instalador de Windows firmado |
| Después | Imagen del servidor publicada en cada tag de release |

Detalles en [ROADMAP.md](ROADMAP.md).

## Contribuir

Las pull requests son bienvenidas. Lee [CONTRIBUTING.md](CONTRIBUTING.md); las contribuciones externas requieren firmar el [CLA](CLA.md). Sigue el [Código de conducta](CODE_OF_CONDUCT.md). Errores e ideas: [abre un issue](https://github.com/coytx/gora/issues). Problemas de seguridad: [SECURITY.md](SECURITY.md). Agentes de programación: [AGENTS.md](AGENTS.md).

## Licencia

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): libre para usar, estudiar, modificar y compartir. Si distribuyes Gora o dejas que otros usen una versión modificada por red, ofréceles tu código fuente bajo AGPL.
- **Licencia comercial** ([COMMERCIAL.md](COMMERCIAL.md)): para modificaciones propietarias, integración en un producto cerrado u ofrecer Gora como servicio sin compartir el código. Contacto: [partners@dopnex.com](mailto:partners@dopnex.com).

Partes de Gora derivan del proyecto Apache-2.0 1Code de 21st.dev; los avisos están en [NOTICE](NOTICE). Los componentes de terceros conservan sus propias licencias. Los nombres y marcas Gora y el golem pertenecen a Coytx & Dopnex. Gora no está afiliado a Anthropic, OpenAI, Moonshot AI, Cursor ni a ninguna otra empresa cuyo producto pueda conectar; todos los nombres pertenecen a sus propietarios.

---

<p align="center"><sub>Hecho en Armenia y Rusia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
