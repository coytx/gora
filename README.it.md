<h1 align="center"><img src="docs/assets/golem-hero.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Orchestratore self-hosted per agenti di programmazione IA.</b><br>
Una richiesta diventa un piano. Claude Code, Codex, Kimi e modelli locali lo eseguono in parallelo sul tuo server. Rispondi alle loro domande dal telefono e annulli tutto ciò che non ti piace.</p>

<p align="center">
  <a href="https://github.com/coytx/gora/releases"><img alt="Release" src="https://img.shields.io/github/v/release/coytx/gora?include_prereleases"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
</p>

<p align="center">
  <a href="README.md">English</a> &middot;
  <a href="README.ru.md">Русский</a> &middot;
  <a href="README.de.md">Deutsch</a> &middot;
  <a href="README.fr.md">Français</a> &middot;
  <a href="README.es.md">Español</a> &middot;
  <b>Italiano</b> &middot;
  <a href="README.pt.md">Português</a> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>L'inglese è la versione di riferimento; le traduzioni possono essere in ritardo.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Si scrive una richiesta, compaiono cinque attività, si apre la domanda di un agente, viene mostrata la scheda del risultato" width="100%">
</p>

Gora è un'app open source per desktop, web e Android, appoggiata a un server che gestisci tu. Descrivi un obiettivo in chat; un pianificatore lo divide in fino a 50 attività con dipendenze; ogni attività gira come agente a sé su un proprio branch git, 8 alla volta per impostazione predefinita.

- **I tuoi abbonamenti, qualsiasi fornitore.** Piani Claude, ChatGPT e Kimi, chiavi API e modelli locali fianco a fianco. Quando uno raggiunge il limite, l'attività prosegue sul motore successivo nell'ordine che hai scelto.
- **Gli agenti chiedono, tu decidi.** Una domanda arriva come scheda sul telefono o su Telegram. Il lavoro finito viene applicato, con Annulla a un clic.
- **Niente lascia il tuo server.** Nessuna analitica, nessun report degli errori, nessun backend ospitato. Codice, file e token restano in un'unica cartella di cui fai il backup.

**Stato:** 0.0.x, usato ogni giorno dai suoi autori, aspettati qualche spigolo. Nessuna app per iPhone; le build non sono firmate.

## Avvio rapido

Ti serve una macchina Linux con SSH (un VPS o un server di casa) e almeno una di queste cose: un abbonamento Claude, ChatGPT o Kimi, una chiave API o un modello locale.

1. **Installa l'app.** Scaricala per macOS, Windows o Linux da [Releases](https://github.com/coytx/gora/releases). Le build non sono firmate: su macOS clic destro, Apri (oppure `xattr -dr com.apple.quarantine /Applications/Gora.app`); su Windows, Ulteriori informazioni, Esegui comunque. A ogni release è allegato `SHA256SUMS`.
2. **Installa il server.** Nell'app collegati via SSH alla tua macchina Linux. Gora la controlla, installa Docker se manca, scarica `ghcr.io/coytx/gora-server`, lo avvia e lo associa, mostrando ogni passaggio ([dettagli](deploy/installer/README.md)).
3. **Collega un motore e invia una richiesta.** Accedi a un fornitore o aggiungi una chiave, apri un progetto e scrivi cosa vuoi costruire.

<details>
<summary>Server a mano (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.116 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

Il server ascolta solo su `127.0.0.1:4820`. Raggiungilo con un tunnel SSH (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard o Tailscale, oppure con un reverse proxy TLS. Non esporre mai direttamente la porta 4820.
</details>

<details>
<summary>Compilare l'app desktop dai sorgenti</summary>

Richiede Node.js 22+ con npm, Python 3 (con `setuptools` da Python 3.12) e una toolchain C/C++. Su macOS: Xcode Command Line Tools con la licenza accettata.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # facoltativo: binario di Claude Code, solo per la modalità agente Claude
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, poi `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Via HTTPS si installa come app ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** un APK precompilato è previsto per il **2026-12-12**. Fino ad allora compilalo da [android/](android/README.md) (`npm ci`, `npm run build:apk`) e associalo con il codice QR mostrato nell'app desktop.
- **Telegram:** crea un bot con @BotFather, incolla il token nelle impostazioni e associa con un codice monouso. Ruoli e comandi: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funzioni

### Una richiesta, molti agenti insieme

Il pianificatore scrive attività con dipendenze; quelle indipendenti partono insieme, e quelle che toccano gli stessi file si aspettano a vicenda. Ogni attività ha un proprio branch git con worktree e un proprio motore: Claude Code, Codex, Kimi, un altro agente ACP, un endpoint compatibile OpenAI o un modello locale.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Una richiesta viene inviata, le attività compaiono una dopo l'altra, un clic apre i passaggi in diretta di un'attività Codex" width="100%">

### Le domande arrivano sul telefono

Un agente che ha bisogno di una decisione chiede e aspetta. La domanda compare sul telefono come scheda con pulsanti di risposta, così il lavoro non si ferma finché non sei di nuovo alla scrivania.

<img src="docs/assets/readme/gif-phone.gif" alt="Il telefono mostra due attività in attesa di una decisione; toccando Rispondi si apre la chat" width="100%">

### Una mappa del tuo codice, disegnata dal codice

Gora analizza il progetto e disegna endpoint, servizi e tabelle, chi chiama chi, con diagrammi di sequenza. Esistono estrattori per Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy e Zod. Gli agenti leggono la stessa mappa.

<img src="docs/assets/readme/gif-structure.gif" alt="La mappa del codice, la griglia dei processi e un diagramma di sequenza del flusso Orders" width="100%">

### Anteprima e revisione accanto alla chat

Avvia il dev server accanto alla chat, controllalo nelle dimensioni telefono, tablet e portatile, scegli un elemento e chiedi a un agente di modificarlo. Il lavoro finito viene applicato; il diff è lì se vuoi leggerlo, e Annulla lo ripristina.

<img src="docs/assets/readme/gif-preview.gif" alt="Il pannello di anteprima nelle dimensioni Auto, Phone, Tablet e Laptop" width="100%">

### Automazioni

Esegui un prompt a orari prefissati o su un evento, per esempio un nuovo commit sul branch principale.

<img src="docs/assets/readme/gif-automations.gif" alt="La finestra «Nuova automazione»; il trigger passa da un orario a un evento" width="100%">

## Inoltre nella confezione

- **Limiti in un unico posto.** La barra dei limiti mostra tutti i tuoi abbonamenti insieme; quando uno è pieno, l'attività passa al motore successivo.
- **Canvas di design.** Gli agenti disegnano schermate, importano da Figma tramite un plugin e le confrontano con un profilo di marca.
- **Telegram.** Parla con gli agenti e rispondi alle loro domande con i pulsanti. Con Telegram Business il bot risponde ai clienti e ti invia schede di lead ([docs](docs/telegram-bot.md)).
- **Agente sul tuo Mac (solo macOS).** File, terminale, app e schermo, ciascuno un permesso separato che concedi tu, ogni azione registrata, Stop in qualsiasi momento.
- **Plugin e MCP.** Pacchetti di skill e server MCP; aggiungi i tuoi server, skill e comandi slash.
- **Spazio di lavoro.** Calendario, finanze, persone, note, board, memoria condivisa tra agenti, una cassaforte cifrata e un disco file.
- **E altro:** modalità piano e sub-agenti, terminale integrato e visualizzatore di file, dettatura vocale, uno strumento a riga di comando `gora` per gli agenti sul server, Studio per immagini, video e suono.
- **12 lingue dell'interfaccia.** Russo, inglese, tedesco, francese, spagnolo, italiano, portoghese, polacco, olandese, ucraino, ceco, svedese. Il client web si installa come app; Android si associa con codice QR.

| Motore | Si collega tramite |
|---|---|
| Claude Code | abbonamento o chiave API |
| Codex | abbonamento ChatGPT o chiave API |
| Kimi | abbonamento o chiave API |
| Cursor, OpenCode, Qwen | la loro CLI |
| Qualsiasi endpoint compatibile OpenAI, modelli locali | il tuo URL e la tua chiave |
| Agenti ACP personalizzati | un comando che configuri tu |

## Come funziona

`richiesta → piano (≤ 50 attività, dipendenze) → agenti in parallelo (un branch ciascuno) → domande a te → applica → Annulla`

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

Il server pianifica, avvia gli agenti, mantiene in corso le loro esecuzioni mentre il portatile dorme e salva tutto in un'unica cartella di profilo (database SQLite, file, cassaforte, log delle esecuzioni) di cui fai il backup come per qualsiasi database. Gli abbonamenti funzionano tramite lo strumento ufficiale di ciascun fornitore e il tuo accesso; le credenziali restano sul tuo server.

## Gora fa per te?

**Sì, se** paghi più di un abbonamento IA, vuoi che gli agenti lavorino a portatile chiuso e vuoi codice e token sulla tua macchina.

**Non ancora, se vuoi:**

- un editor con autocompletamento IA (Gora non lo ha; usalo accanto al tuo IDE);
- agenti nel cloud di qualcun altro senza ospitare nulla (serve un server);
- un'app per iPhone (c'è solo il client web);
- installer firmati (nella roadmap).

Gora parla solo con i servizi che configuri tu: fornitori di agenti ed endpoint di modelli con le tue chiavi, il tuo server e, se li attivi, CDN pubbliche facoltative. L'IA tocca il tuo computer solo tramite gli strumenti che concedi.

## Roadmap

| Quando | Cosa |
|---|---|
| Entro il 2026-12-12 | APK Android precompilato in Releases |
| Poi | Build macOS firmate e notarizzate; installer Windows firmato |
| Poi | Immagine del server pubblicata a ogni tag di release |

Dettagli in [ROADMAP.md](ROADMAP.md).

## Contribuire

Le pull request sono benvenute. Leggi [CONTRIBUTING.md](CONTRIBUTING.md); i contributi esterni richiedono la firma del [CLA](CLA.md). Rispetta il [Codice di condotta](CODE_OF_CONDUCT.md). Bug e idee: [apri una issue](https://github.com/coytx/gora/issues). Problemi di sicurezza: [SECURITY.md](SECURITY.md). Agenti di programmazione: [AGENTS.md](AGENTS.md).

## Licenza

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): libero da usare, studiare, modificare e condividere. Se distribuisci Gora o lasci che altri usino una versione modificata in rete, offri loro il tuo sorgente sotto AGPL.
- **Licenza commerciale** ([COMMERCIAL.md](COMMERCIAL.md)): per modifiche proprietarie, integrazione in un prodotto chiuso o per offrire Gora come servizio senza condividere il sorgente. Contatto: [partners@dopnex.com](mailto:partners@dopnex.com).

Parti di Gora derivano dal progetto Apache-2.0 1Code di 21st.dev; gli avvisi sono in [NOTICE](NOTICE). I componenti di terze parti mantengono le proprie licenze. I nomi e i marchi Gora e il golem appartengono a Coytx & Dopnex. Gora non è affiliato ad Anthropic, OpenAI, Moonshot AI, Cursor né ad altre aziende i cui prodotti può collegare; tutti i nomi appartengono ai rispettivi proprietari.

---

<p align="center"><sub>Fatto in Armenia e Russia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
