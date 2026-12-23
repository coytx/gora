<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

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
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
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
- **Android:** un APK precompilato arriverà dopo il redesign del client mobile. Fino ad allora compilalo da [android/](android/README.md) (`npm ci`, `npm run build:apk`) e associalo con il codice QR mostrato nell'app desktop.
- **Telegram:** crea un bot con @BotFather, incolla il token nelle impostazioni e associa con un codice monouso. Ruoli e comandi: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funzioni

### Una richiesta, molti agenti insieme

Il pianificatore scrive attività con dipendenze; quelle indipendenti partono insieme, e quelle che toccano gli stessi file si aspettano a vicenda. Ogni attività ha un proprio branch git con worktree e un proprio motore: Claude Code, Codex, Kimi, un altro agente ACP, un endpoint compatibile OpenAI o un modello locale.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Una richiesta viene inviata, le attività compaiono una dopo l'altra, un clic apre i passaggi in diretta di un'attività Codex" width="100%">

### Le domande arrivano sul telefono

Un agente che ha bisogno di una decisione chiede e aspetta. La domanda compare sul telefono come scheda con pulsanti di risposta, così il lavoro non si ferma finché non sei di nuovo alla scrivania.

<img src="docs/assets/readme/gif-phone.gif" alt="Il telefono mostra due attività in attesa di una decisione; toccando Rispondi si apre la chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Quattro schermate del telefono: elenco dei progetti, menu di un progetto, agenti al lavoro e mockup del sito di una panetteria" width="100%">

<sub>Il client Android ridisegnato: progetti, tutto ciò che contiene un progetto, agenti al lavoro e mockup. Il suo codice sorgente non è ancora in <code>android/</code> e per ora l'interfaccia è in russo.</sub>

### Una mappa del tuo codice, disegnata dal codice

Gora analizza il progetto e disegna endpoint, servizi e tabelle, chi chiama chi, con diagrammi di sequenza. Esistono estrattori per Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy e Zod. Gli agenti leggono la stessa mappa.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="La mappa del codice nella versione attuale: app, endpoint, tabelle, un servizio esterno e le chiamate tra loro" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="La mappa del codice, la griglia dei processi e un diagramma di sequenza del flusso Orders" width="100%">

### Schema: prima si disegnano le schermate, poi si scrive il codice

Accanto alla mappa, la scheda «Schema» contiene un'area di design. Qui gli agenti disegnano le schermate del progetto: versioni desktop e telefono affiancate, raggruppate in sezioni e composte con il kit di interfaccia del progetto stesso. Colori e caratteri stanno nel brand del progetto. Puoi spostare gli elementi a mano, chiedere una modifica all'IA e approvare una schermata prima che diventi codice.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="A sinistra la chat di un progetto con la domanda di un agente, a destra la pagina d'ordine disegnata" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="L'area di design: livelli, pagina d'ordine e checkout in formato desktop e telefono, brand del progetto con colori e caratteri" width="100%">

### Anteprima e revisione accanto alla chat

Avvia il dev server accanto alla chat, controllalo nelle dimensioni telefono, tablet e portatile, scegli un elemento e chiedi a un agente di modificarlo. Il lavoro finito viene applicato; il diff è lì se vuoi leggerlo, e Annulla lo ripristina.

<img src="docs/assets/readme/gif-preview.gif" alt="Il pannello di anteprima nelle dimensioni Auto, Phone, Tablet e Laptop" width="100%">

### Automazioni

Esegui un prompt a orari prefissati o su un evento, per esempio un nuovo commit sul branch principale.

<img src="docs/assets/readme/gif-automations.gif" alt="La finestra «Nuova automazione»; il trigger passa da un orario a un evento" width="100%">

## Inoltre nella confezione

- **Limiti in un unico posto.** La barra dei limiti mostra tutti i tuoi abbonamenti insieme; quando uno è pieno, l'attività passa al motore successivo.
- **Canvas di design.** Gli agenti disegnano schermate in un linguaggio di scena compatto, con un kit di 29 componenti d'app, 160 icone e il font Geist; un lint del layout, screenshot in chiaro e scuro e un passaggio di critica controllano ogni board prima che venga mostrata. L'editor ha l'aspetto e il comportamento di uno strumento di design, anche sul telefono. Importazione da Figma tramite un plugin.
- **Telegram.** Parla con gli agenti e rispondi alle loro domande con i pulsanti. Con Telegram Business il bot risponde ai clienti e ti invia schede di lead ([docs](docs/telegram-bot.md)).
- **Agente sul tuo Mac (solo macOS).** File, terminale, app e schermo, ciascuno un permesso separato che concedi tu, ogni azione registrata, Stop in qualsiasi momento.
- **Plugin e MCP in un'unica pagina.** Pacchetti di skill e server MCP con lo stato reale dei server; ogni installazione dice cosa è successo. Aggiungi i tuoi server, skill e comandi slash.
- **Accesso con GitHub.** Collega il tuo account nelle impostazioni (codice dispositivo, nessun token da incollare) e crea un progetto direttamente da uno dei tuoi repository.
- **Progetti privati.** Nascondi un progetto dietro un PIN di 4–6 cifre.
- **Il tuo IP di uscita.** Fai passare il traffico in uscita del server dal tuo VDS; Gora lo configura via SSH e mostra lo stato nella barra di stato.
- **Pulizia.** Una pulizia notturna rimuove i worktree delle attività concluse, i container fermi e gli artefatti obsoleti.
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

## FAQ

### Cosa succede se due agenti toccano lo stesso file?

Gora cerca di impedire che lo facciano contemporaneamente. Quando l'agente principale crea un'attività, indica i percorsi che può modificare (`scopePaths`). Se una nuova attività di scrittura si sovrappone a una attiva (stesso file, o un percorso dentro la cartella dell'altra), Gora la mette automaticamente dopo la precedente, e parte da sola quando quella finisce. Le attività di piano in sola lettura non vengono mai ritardate, e un'attività ferma in attesa della tua risposta non blocca nessuno.

I limiti: funziona sui percorsi dichiarati dall'agente principale, a livello di file e cartelle, non di riga. Gora non osserva ciò che un agente modifica davvero, quindi una modifica non dichiarata qui non viene rilevata. Inoltre non è uno scheduler globale: una nuova attività viene confrontata con le attività già attive della stessa chat di progetto. Se per via di percorsi troppo ampi un piano diventa quasi sequenziale, Gora lo segnala all'agente principale, che deve restringere i percorsi o riunire i file condivisi in un'unica attività.

### E se lo stesso file cambia comunque in due punti?

Il conflitto emerge quando il lavoro finito viene unito al ramo principale. Gora unisce un'attività alla volta per progetto, nell'ordine di completamento. Se l'unione va in conflitto, viene annullata (il ramo principale resta intatto) e all'agente dell'attività si chiede una volta di unire il ramo principale attuale nella sua copia, risolvere ogni sovrapposizione rispettando l'intento di entrambe le parti, rieseguire i controlli e segnalare di nuovo il completamento. Poi Gora lo unisce di nuovo da sola. Non serve una persona; se l'agente non ci riesce, la scheda mostra i file in conflitto e la chat principale viene avvisata.

### Chi controlla il lavoro prima che arrivi su main? Il risultato combinato viene testato?

Ogni agente esegue i propri controlli nel proprio worktree prima di dichiarare di aver finito (typecheck, test, qualunque cosa il progetto definisca in `.gora/checks.yaml`). I controlli passano per un registro che calcola l'impronta degli input: un controllo superato non viene ripetuto finché i suoi input non cambiano, e un fallimento non viene mai messo in cache.

Testare il risultato combinato di più attività prima dell'unione automatica (una coda di merge che esegue i tuoi test sulla somma delle modifiche e individua API incompatibili) arriverà in uno dei prossimi aggiornamenti. Per ora un'unione pulita nel testo ma incompatibile nel significato può arrivare su main. Nel frattempo c'è questo: all'agente principale viene detto di eseguire lui stesso i controlli dopo gli aiutanti e di sistemare l'integrazione; le attività con `dependsOn` partono con il lavoro finito dei predecessori già unito; ogni unione automatica è un commit a sé con un pulsante «Annulla». Un progetto può inoltre passare alla modalità manuale, in cui rivedi e accetti ogni risultato tu stesso.

### E le migrazioni e i file condivisi che «non sono di nessuno»?

Non esiste un blocco dedicato alle migrazioni. Valgono gli stessi meccanismi: dichiara la cartella delle migrazioni nell'ambito dell'attività che ne è responsabile, e le attività che la dichiarano a loro volta si mettono in coda dietro di essa. Se la tua stessa modifica rompe un test o una fixture fuori dal tuo ambito (per esempio un'asserzione sull'«ultima migrazione»), all'agente viene detto di correggerlo con la modifica minima e di elencarla nel rapporto invece di fermarsi a chiedere. Le domande su denaro, cancellazioni, pubblicazione, credenziali e tutto ciò che è irreversibile continuano ad arrivare a te.

### Serve un rebase a mano?

No. Il lavoro finito viene unito (merge, non rebase) al ramo principale automaticamente, con un commit di merge che «Annulla» ripristina esattamente. Se la tua cartella principale ha modifiche non salvate, Gora unisce accanto a esse e non tocca mai i file che stai modificando; se il lavoro cambia proprio quei file, aspetta che tu salvi. Solo i progetti in modalità manuale richiedono che tu prema accetta.

### I worktree condividono porte e database?

I file no: ogni attività ha il proprio worktree git. L'ambiente di esecuzione per ora resta condiviso: gli agenti su un server usano un demone Docker rootless e pubblicano le porte di test da un unico intervallo (20000-20999 per impostazione predefinita). Un blocco di porte proprio e un database usa e getta per ogni attività arriveranno in aggiornamenti futuri. Agli agenti viene detto di dare un nome ai progetti compose, impostare limiti di memoria, evitare porte fisse e spegnere i container al termine. I lavori pesanti passano per una coda condivisa per non esaurire la memoria, i container possono portare l'etichetta `gora.task` e vengono rimossi quando finisce la loro attività, e un addetto alla pulizia ferma i container più vecchi di 24 ore.

### In generale, come si evita che i worktree si pestino i piedi?

Un worktree e un ramo per attività, ambiti disgiunti, ordine automatico in caso di sovrapposizione, aiutanti che non eseguono git né installano pacchetti nella cartella di altri, un'unione alla volta per progetto e limiti di risorse per i processi degli agenti. Tutto il resto è compito dell'agente principale quando divide il lavoro.

### È vero che «la coda è più difficile del parallelismo»? Passerò mezza giornata a risolvere conflitti?

La coda è davvero la parte difficile, e Gora copre il caso comune: una sovrapposizione di ambiti dichiarati diventa un ordine. Quanto funzioni bene dipende da come si divide il lavoro; per questo all'agente principale viene detto di preferire molte piccole attività con percorsi disgiunti, di usare `dependsOn` solo quando un'attività legge davvero il risultato della precedente (una dipendente aspetta tutta la catena) e di fare prima un'attività di contratto condiviso. In pratica i conflitti tornano all'agente che li ha causati, non a te.

### Dove girano gli agenti? Devo badare al server?

Su un server tuo (Linux, Docker). L'installer configura il server Gora, e uno script opzionale per l'host prepara un demone Docker rootless per gli agenti, con limiti di memoria e CPU e l'addetto alla pulizia citato sopra. Prima di aggiornare il server, Gora entra in modalità drain: le attività in corso salvano il lavoro in un commit WIP e vanno in pausa, non parte nulla di nuovo, e dopo il riavvio le attività riprendono da sole. L'app sul telefono e il desktop si riconnettono allo stesso server.

### Gli installer sono firmati? L'auto-hosting è sicuro?

In parte. Gli aggiornamenti in sé sono verificati: ogni release porta un manifesto firmato con Ed25519, l'app controlla la firma con una chiave incorporata e poi sha256 e dimensione del download prima di installare qualsiasi cosa. Gli installer, invece, non sono ancora firmati con certificati Apple o Windows. Le build macOS dalla CI hanno firma ad-hoc (senza Apple Developer ID), quindi Gatekeeper ti chiederà di confermare il primo avvio. Le build Windows non sono firmate e SmartScreen avviserà; gli aggiornamenti automatici su Windows sono disattivati per impostazione predefinita e non sono stati provati su un vero Windows. Il server gira come container: fissa l'immagine per digest nell'installer e verifica il `SHA256SUMS` di una release se la scarichi a mano. La firma degli installer con certificati Apple e Windows e la firma dell'immagine del server arriveranno in aggiornamenti futuri.

### Miti

**«Mezza giornata se ne va in conflitti.»** I conflitti li risolve l'agente proprietario dell'attività, automaticamente, e solo dopo che Gora ha già messo in ordine le attività con ambiti dichiarati sovrapposti. I conflitti logici che un merge testuale non vede saranno coperti dalla coda di merge che testa il risultato combinato, prevista nei prossimi aggiornamenti; fino ad allora la risposta è «Annulla» e una divisione migliore, non un rebase manuale.

**«Il multi-agente è fumo se non si può modificare un file contemporaneamente.»** Gora non cerca nemmeno di far scrivere due agenti sullo stesso file nello stesso momento. Li mette in coda, il che è più economico e sicuro che unire due modifiche in corso: in parallelo va il lavoro sui file indipendenti, e i file condivisi vanno uno dopo l'altro.

## Roadmap

| Quando | Cosa |
|---|---|
| Poi | APK Android precompilato in Releases, dopo il redesign del client mobile |
| Poi | Build macOS firmate e notarizzate; installer Windows firmato |
| Poi | Immagine del server pubblicata a ogni tag di release |
| Poi | Coda di merge che testa le modifiche combinate prima dell'unione automatica |
| Poi | Blocco di porte dedicato e database usa e getta per ogni attività |
| Poi | Immagine del server firmata |

Dettagli in [ROADMAP.md](ROADMAP.md).

## Contribuire

Le pull request sono benvenute. Leggi [CONTRIBUTING.md](CONTRIBUTING.md); i contributi esterni richiedono la firma del [CLA](CLA.md). Rispetta il [Codice di condotta](CODE_OF_CONDUCT.md). Bug e idee: [apri una issue](https://github.com/coytx/gora/issues). Problemi di sicurezza: [SECURITY.md](SECURITY.md). Agenti di programmazione: [AGENTS.md](AGENTS.md).

## Licenza

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): libero da usare, studiare, modificare e condividere. Se distribuisci Gora o lasci che altri usino una versione modificata in rete, offri loro il tuo sorgente sotto AGPL.
- **Licenza commerciale** ([COMMERCIAL.md](COMMERCIAL.md)): per modifiche proprietarie, integrazione in un prodotto chiuso o per offrire Gora come servizio senza condividere il sorgente. Contatto: [partners@dopnex.com](mailto:partners@dopnex.com).

Parti di Gora derivano dal progetto Apache-2.0 1Code di 21st.dev; gli avvisi sono in [NOTICE](NOTICE). I componenti di terze parti mantengono le proprie licenze. I nomi e i marchi Gora e il marchio del serpente appartengono a Coytx & Dopnex. Gora non è affiliato ad Anthropic, OpenAI, Moonshot AI, Cursor né ad altre aziende i cui prodotti può collegare; tutti i nomi appartengono ai rispettivi proprietari.

---

<p align="center"><sub>Fatto in Armenia e Russia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
