<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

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
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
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
- **Android:** un APK ya compilado llegará después del rediseño del cliente móvil. Hasta entonces, compílalo desde [android/](android/README.md) (`npm ci`, `npm run build:apk`) y vincúlalo con el código QR de la app de escritorio.
- **Telegram:** crea un bot con @BotFather, pega el token en los ajustes y vincula con un código de un solo uso. Roles y comandos: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funciones

### Una petición, muchos agentes a la vez

El planificador escribe tareas con dependencias; las independientes arrancan juntas y las que tocan los mismos archivos esperan entre sí. Cada tarea tiene su propia rama de git y worktree, y su propio motor: Claude Code, Codex, Kimi, otro agente ACP, un endpoint compatible con OpenAI o un modelo local.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Se envía una petición, las tareas aparecen una tras otra, un clic abre los pasos en vivo de una tarea de Codex" width="100%">

### Las preguntas llegan a tu móvil

Un agente que necesita una decisión pregunta y espera. La pregunta aparece en el móvil como una tarjeta con botones de respuesta, así el trabajo no se detiene hasta que vuelvas al escritorio.

<img src="docs/assets/readme/gif-phone.gif" alt="El móvil muestra dos tareas a la espera de una decisión; al tocar Responder se abre el chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Cuatro pantallas de teléfono: lista de proyectos, menú de un proyecto, agentes trabajando y maquetas del sitio de una panadería" width="100%">

<sub>El cliente de Android rediseñado: proyectos, todo lo que contiene un proyecto, agentes trabajando y maquetas. Su código fuente aún no está en <code>android/</code> y, por ahora, su interfaz está en ruso.</sub>

### Un mapa de tu código, dibujado a partir del código

Gora analiza el proyecto y dibuja endpoints, servicios y tablas, quién llama a quién, con diagramas de secuencia. Hay extractores para Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy y Zod. Los agentes leen el mismo mapa.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="El mapa del código en la versión actual: aplicación, endpoints, tablas, un servicio externo y las llamadas entre ellos" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="El mapa del código, la cuadrícula de procesos y un diagrama de secuencia del flujo Orders" width="100%">

### Esquema: primero se diseñan las pantallas, luego se programan

Junto al mapa, la pestaña «Esquema» incluye un lienzo de diseño. Los agentes dibujan en él las pantallas del proyecto: las versiones de ordenador y de teléfono una al lado de la otra, agrupadas en secciones y montadas con el kit de interfaz del propio proyecto. Los colores y las fuentes están en la marca del proyecto. Puedes mover elementos a mano, pedir un cambio a la IA y aprobar una pantalla antes de que se convierta en código.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="A la izquierda, el chat de un proyecto con la pregunta de un agente; a la derecha, la página de pedidos dibujada" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="El lienzo: capas, página de pedidos y pago en tamaños de ordenador y teléfono, y la marca del proyecto con sus colores y fuentes" width="100%">

### Vista previa y revisión junto al chat

Ejecuta el servidor de desarrollo junto al chat, compruébalo en tamaños de móvil, tableta y portátil, elige un elemento y pide a un agente que lo cambie. El trabajo terminado se aplica; el diff está ahí si quieres leerlo, y Deshacer lo revierte.

<img src="docs/assets/readme/gif-preview.gif" alt="El panel de vista previa en tamaños Auto, Phone, Tablet y Laptop" width="100%">

### Automatizaciones

Ejecuta un prompt según un horario o ante un evento, por ejemplo un nuevo commit en la rama principal.

<img src="docs/assets/readme/gif-automations.gif" alt="El diálogo «Nueva automatización»; el disparador cambia de horario a evento" width="100%">

## También incluye

- **Límites en un solo lugar.** La barra de límites muestra todas tus suscripciones juntas; cuando una se llena, la tarea pasa al siguiente motor.
- **Lienzo de diseño.** Los agentes dibujan pantallas en un lenguaje de escena compacto, con un kit de 29 componentes de app, 160 iconos y la fuente Geist; un lint de maquetación, capturas en claro y oscuro y una pasada de crítica revisan cada tablero antes de mostrarlo. El editor se ve y funciona como una herramienta de diseño, también en el móvil. Importación desde Figma mediante un plugin.
- **Telegram.** Habla con los agentes y responde a sus preguntas con botones. Con Telegram Business el bot atiende a clientes y te envía tarjetas de leads ([docs](docs/telegram-bot.md)).
- **Agente en tu Mac (solo macOS).** Archivos, terminal, apps y pantalla, cada uno un permiso aparte que tú concedes, cada acción registrada, Stop en cualquier momento.
- **Plugins y MCP en una sola página.** Paquetes de skills y servidores MCP con el estado real de los servidores; cada instalación dice qué ocurrió. Añade tus propios servidores, skills y comandos slash.
- **Inicio de sesión con GitHub.** Conecta tu cuenta en Ajustes (código de dispositivo, sin pegar ningún token) y crea un proyecto directamente desde uno de tus repositorios.
- **Proyectos privados.** Oculta un proyecto tras un PIN de 4 a 6 dígitos.
- **Tu propia IP de salida.** Envía el tráfico saliente del servidor a través de tu propio VDS; Gora lo configura por SSH y muestra el estado en la barra de estado.
- **Mantenimiento.** Una limpieza nocturna elimina los worktrees de tareas terminadas, los contenedores detenidos y los artefactos obsoletos.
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

## FAQ

### ¿Qué pasa si dos agentes tocan el mismo archivo?

Gora intenta evitar que lo hagan a la vez. Cuando el agente principal crea una tarea, indica las rutas que puede modificar (`scopePaths`). Si una nueva tarea de escritura se solapa con una activa (el mismo archivo, o una ruta dentro de la carpeta de la otra), Gora la pone automáticamente detrás de la anterior y arranca sola cuando esa termina. Las tareas de plan de solo lectura nunca se retrasan, y una tarea parada esperando tu respuesta no bloquea a nadie.

Los límites: funciona con las rutas que declaró el agente principal, a nivel de archivo y carpeta, no de línea. Gora no vigila lo que un agente edita realmente, así que una edición no declarada no se detecta aquí. Tampoco es un planificador global: una tarea nueva se compara con las tareas ya activas del mismo chat de proyecto. Si por rutas demasiado amplias el plan queda casi en serie, Gora se lo indica al agente principal, que debe acotar las rutas o reunir los archivos compartidos en una sola tarea.

### ¿Y si el mismo archivo cambia igualmente en dos sitios?

El conflicto aparece al incorporar el trabajo terminado a la rama principal. Gora incorpora una tarea cada vez por proyecto, en el orden en que terminan. Si la fusión entra en conflicto, se aborta (la rama principal queda intacta) y se pide una vez al agente de la propia tarea que fusione la rama principal actual en su copia, resuelva cada solapamiento respetando la intención de ambos lados, vuelva a ejecutar sus comprobaciones e informe de nuevo. Después Gora la incorpora otra vez por sí misma. No hace falta una persona; si el agente no lo consigue, la tarjeta muestra los archivos en conflicto y se avisa al chat principal.

### ¿Quién comprueba el trabajo antes de que llegue a main? ¿Se prueba el resultado combinado?

Cada agente ejecuta sus propias comprobaciones en su worktree antes de informar de que ha terminado (typecheck, tests, lo que el proyecto defina en `.gora/checks.yaml`). Las comprobaciones pasan por un registro que calcula una huella de las entradas: una comprobación superada no se repite mientras sus entradas no cambien, y un fallo nunca se guarda en caché.

Probar el resultado combinado de varias tareas antes de la fusión automática (una cola de fusión que ejecuta tus tests sobre la suma de los cambios y detecta APIs incompatibles) llegará en una de las próximas actualizaciones. De momento, una fusión limpia en el texto pero incompatible en el significado puede llegar a main. Lo que hay mientras tanto: al agente principal se le indica que, tras los ayudantes, ejecute él mismo las comprobaciones y arregle la integración; las tareas con `dependsOn` arrancan con el trabajo terminado de sus predecesoras ya fusionado; cada incorporación automática es un commit propio con un botón «Deshacer». Además, un proyecto puede pasar a modo manual, donde revisas y aceptas cada resultado tú mismo.

### ¿Y las migraciones y los archivos compartidos que «no son de nadie»?

No hay un bloqueo específico de migraciones. Valen los mismos mecanismos: declara la carpeta de migraciones en el alcance de la tarea que es su dueña, y las tareas que también la declaren se pondrán en cola detrás. Si tu propio cambio rompe un test o un fixture fuera de tu alcance (por ejemplo una aserción de «última migración»), al agente se le indica que lo arregle con la edición mínima y lo anote en su informe, en lugar de detenerse a preguntar. Las preguntas sobre dinero, borrado, publicación, credenciales o cualquier cosa irreversible siguen llegándote a ti.

### ¿Hay que hacer rebase a mano?

No. El trabajo terminado se fusiona (merge, no rebase) en la rama principal automáticamente, con un commit de fusión que «Deshacer» revierte exactamente. Si tu carpeta principal tiene ediciones sin guardar, Gora fusiona a su lado y nunca toca los archivos que estás editando; si el trabajo cambia justo esos archivos, espera a que guardes. Solo los proyectos en modo manual requieren que pulses aceptar.

### ¿Los worktrees comparten puertos y bases de datos?

Los archivos no: cada tarea tiene su propio worktree de git. El entorno de ejecución sigue siendo compartido por ahora: los agentes en un servidor usan un demonio de Docker sin root y publican puertos de prueba de un único rango (20000-20999 por defecto). Un bloque de puertos propio y una base de datos desechable por tarea llegarán en futuras actualizaciones. A los agentes se les indica que nombren sus proyectos de compose, pongan límites de memoria, no usen puertos fijos y apaguen sus contenedores al terminar. Los trabajos pesados pasan por una cola compartida para no agotar la memoria, los contenedores pueden llevar la etiqueta `gora.task` y se eliminan cuando termina su tarea, y un limpiador detiene los contenedores de más de 24 horas.

### ¿Cómo se evita en general que los worktrees se pisen?

Un worktree y una rama por tarea, alcances separados, orden automático cuando se solapan, ayudantes que no ejecutan git ni instalan paquetes en carpetas ajenas, una incorporación a la vez por proyecto y límites de recursos para los procesos de los agentes. Todo lo demás es trabajo del agente principal al dividir las tareas.

### ¿Es verdad que «la cola es más difícil que el paralelismo»? ¿Pasaré medio día resolviendo conflictos?

La cola es la parte difícil, y Gora cubre el caso habitual: un solapamiento de alcances declarados se convierte en orden. Lo bien que funcione depende de cómo se divida el trabajo, por eso al agente principal se le indica que prefiera muchas tareas pequeñas con rutas separadas, que use `dependsOn` solo cuando una tarea realmente lee el resultado de su predecesora (una dependiente espera a toda la cadena) y que haga primero una tarea de contrato compartido. En la práctica los conflictos vuelven al agente que los causó, no a ti.

### ¿Dónde se ejecutan los agentes? ¿Tengo que cuidar el servidor?

En un servidor tuyo (Linux, Docker). El instalador configura el servidor de Gora, y un script opcional del host prepara un demonio de Docker sin root para los agentes, con techos de memoria y CPU y el limpiador mencionado. Antes de actualizar el servidor, Gora entra en modo drain: las tareas en curso guardan su trabajo en un commit WIP y se pausan, no arranca nada nuevo, y tras el reinicio las tareas continúan solas. La app del móvil y el escritorio se reconectan al mismo servidor.

### ¿Están firmados los instaladores? ¿Es seguro el autoalojamiento?

En parte. Las actualizaciones en sí se verifican: cada versión lleva un manifiesto firmado con Ed25519, la app comprueba la firma con una clave incorporada y luego el sha256 y el tamaño de la descarga antes de instalar nada. Lo que aún no está firmado con certificados de Apple ni de Windows son los instaladores. Las compilaciones de macOS de la CI llevan firma ad-hoc (sin Apple Developer ID), por lo que Gatekeeper te pedirá confirmar el primer arranque. Las de Windows no están firmadas y SmartScreen avisará; las actualizaciones automáticas en Windows están desactivadas por defecto y no se han probado en un Windows real. El servidor se ejecuta como contenedor: fija la imagen por digest en el instalador y verifica el `SHA256SUMS` de una versión si la descargas a mano. La firma de los instaladores con certificados de Apple y Windows y la firma de la imagen del servidor llegarán en futuras actualizaciones.

### Mitos

**«Medio día se va en resolver conflictos».** Los conflictos los resuelve el agente dueño de la tarea, automáticamente, y solo después de que Gora haya puesto en orden las tareas con alcances solapados. Los conflictos lógicos que una fusión de texto no ve los cubrirá la cola de fusión que prueba el resultado combinado, prevista para las próximas actualizaciones; hasta entonces la respuesta es «Deshacer» y una mejor división, no un rebase manual.

**«Multiagente es humo si no se puede editar un archivo a la vez».** Gora ni siquiera intenta que dos agentes escriban en el mismo archivo a la vez. Los pone en cola, que es más barato y seguro que fusionar dos ediciones en vivo: en paralelo va el trabajo sobre archivos independientes, y los archivos compartidos van uno tras otro.

## Hoja de ruta

| Cuándo | Qué |
|---|---|
| Después | APK de Android ya compilado en Releases, tras el rediseño del cliente móvil |
| Después | Compilaciones de macOS firmadas y notarizadas; instalador de Windows firmado |
| Después | Imagen del servidor publicada en cada tag de release |
| Después | Cola de fusión que prueba los cambios combinados antes de la fusión automática |
| Después | Bloque de puertos propio y base de datos desechable por tarea |
| Después | Imagen del servidor firmada |

Detalles en [ROADMAP.md](ROADMAP.md).

## Contribuir

Las pull requests son bienvenidas. Lee [CONTRIBUTING.md](CONTRIBUTING.md); las contribuciones externas requieren firmar el [CLA](CLA.md). Sigue el [Código de conducta](CODE_OF_CONDUCT.md). Errores e ideas: [abre un issue](https://github.com/coytx/gora/issues). Problemas de seguridad: [SECURITY.md](SECURITY.md). Agentes de programación: [AGENTS.md](AGENTS.md).

## Licencia

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): libre para usar, estudiar, modificar y compartir. Si distribuyes Gora o dejas que otros usen una versión modificada por red, ofréceles tu código fuente bajo AGPL.
- **Licencia comercial** ([COMMERCIAL.md](COMMERCIAL.md)): para modificaciones propietarias, integración en un producto cerrado u ofrecer Gora como servicio sin compartir el código. Contacto: [partners@dopnex.com](mailto:partners@dopnex.com).

Partes de Gora derivan del proyecto Apache-2.0 1Code de 21st.dev; los avisos están en [NOTICE](NOTICE). Los componentes de terceros conservan sus propias licencias. Los nombres y marcas Gora y la marca de la serpiente pertenecen a Coytx & Dopnex. Gora no está afiliado a Anthropic, OpenAI, Moonshot AI, Cursor ni a ninguna otra empresa cuyo producto pueda conectar; todos los nombres pertenecen a sus propietarios.

---

<p align="center"><sub>Hecho en Armenia y Rusia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
