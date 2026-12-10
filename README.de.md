<h1 align="center"><img src="docs/assets/golem-hero.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Selbst gehosteter Orchestrator für KI-Coding-Agenten.</b><br>
Aus einer Anfrage wird ein Plan. Claude Code, Codex, Kimi und lokale Modelle führen ihn parallel auf Ihrem Server aus. Sie beantworten Rückfragen vom Handy und machen alles rückgängig, was Ihnen nicht gefällt.</p>

<p align="center">
  <a href="https://github.com/coytx/gora/releases"><img alt="Release" src="https://img.shields.io/github/v/release/coytx/gora?include_prereleases"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
</p>

<p align="center">
  <a href="README.md">English</a> &middot;
  <a href="README.ru.md">Русский</a> &middot;
  <b>Deutsch</b> &middot;
  <a href="README.fr.md">Français</a> &middot;
  <a href="README.es.md">Español</a> &middot;
  <a href="README.it.md">Italiano</a> &middot;
  <a href="README.pt.md">Português</a> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>Englisch ist die maßgebliche Fassung; Übersetzungen können hinterherhinken.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Eine Anfrage wird getippt, fünf Aufgaben erscheinen, die Frage eines Agenten öffnet sich, die Ergebniskarte wird gezeigt" width="100%">
</p>

Gora ist eine Open-Source-App für Desktop, Web und Android, die mit einem Server arbeitet, den Sie selbst betreiben. Sie beschreiben ein Ziel im Chat; ein Planer teilt es in bis zu 50 Aufgaben mit Abhängigkeiten auf; jede Aufgabe läuft als eigener Agent auf einem eigenen Git-Branch, standardmäßig 8 gleichzeitig.

- **Ihre Abos, jeder Anbieter.** Claude-, ChatGPT- und Kimi-Tarife, API-Schlüssel und lokale Modelle nebeneinander. Ist bei einem das Limit erreicht, läuft die Aufgabe auf der nächsten Engine in Ihrer Reihenfolge weiter.
- **Agenten fragen, Sie entscheiden.** Eine Frage kommt als Karte auf Ihr Handy oder in Telegram. Fertige Arbeit wird übernommen, mit Rückgängig per Klick.
- **Nichts verlässt Ihren Server.** Keine Analytik, keine Fehlerberichte, kein fremdes Backend. Code, Dateien und Tokens liegen in einem Verzeichnis, das Sie sichern.

**Stand:** 0.0.x, wird von den Autoren täglich genutzt, Ecken und Kanten sind zu erwarten. Keine iPhone-App; die Builds sind nicht signiert.

## Schnellstart

Sie brauchen einen Linux-Rechner mit SSH (VPS oder Heimserver) und mindestens eines von: Claude-, ChatGPT- oder Kimi-Abo, API-Schlüssel oder lokales Modell.

1. **App installieren.** Laden Sie sie für macOS, Windows oder Linux von [Releases](https://github.com/coytx/gora/releases) herunter. Die Builds sind nicht signiert: unter macOS Rechtsklick, Öffnen (oder `xattr -dr com.apple.quarantine /Applications/Gora.app`); unter Windows Weitere Informationen, Trotzdem ausführen. Jedem Release liegt `SHA256SUMS` bei.
2. **Server installieren.** Verbinden Sie sich in der App per SSH mit Ihrem Linux-Rechner. Gora prüft ihn, installiert bei Bedarf Docker, lädt `ghcr.io/coytx/gora-server`, startet es und koppelt, wobei jeder Schritt angezeigt wird ([Details](deploy/installer/README.md)).
3. **Engine verbinden und Anfrage senden.** Melden Sie sich bei einem Anbieter an oder fügen Sie einen Schlüssel hinzu, öffnen Sie ein Projekt und schreiben Sie, was gebaut werden soll.

<details>
<summary>Server von Hand (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.116 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

Der Server lauscht nur auf `127.0.0.1:4820`. Erreichen Sie ihn über einen SSH-Tunnel (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard oder Tailscale oder einen TLS-Reverse-Proxy. Port 4820 niemals direkt freigeben.
</details>

<details>
<summary>Desktop-App aus dem Quellcode bauen</summary>

Benötigt Node.js 22+ mit npm, Python 3 (ab Python 3.12 mit `setuptools`) und eine C/C++-Toolchain. Unter macOS: Xcode Command Line Tools mit akzeptierter Lizenz.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # optional: Claude-Code-Binary, nur für den Claude-Agentenmodus
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, dann `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Über HTTPS lässt es sich als App installieren ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** eine fertige APK ist für den **2026-12-12** geplant. Bis dahin bauen Sie sie aus [android/](android/README.md) (`npm ci`, `npm run build:apk`) und koppeln per QR-Code aus der Desktop-App.
- **Telegram:** Bot bei @BotFather anlegen, Token in den Einstellungen einfügen und per Einmalcode koppeln. Rollen und Befehle: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funktionen

### Eine Anfrage, viele Agenten gleichzeitig

Der Planer schreibt Aufgaben mit Abhängigkeiten; unabhängige starten gemeinsam, Aufgaben, die dieselben Dateien berühren, warten aufeinander. Jede Aufgabe bekommt einen eigenen Git-Branch samt Worktree und eine eigene Engine: Claude Code, Codex, Kimi, einen anderen ACP-Agenten, einen OpenAI-kompatiblen Endpunkt oder ein lokales Modell.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Eine Anfrage wird gesendet, Aufgaben erscheinen nacheinander, ein Klick öffnet die Live-Schritte einer Codex-Aufgabe" width="100%">

### Fragen erreichen Ihr Handy

Ein Agent, der eine Entscheidung braucht, fragt und wartet. Die Frage erscheint auf dem Handy als Karte mit Antwortknöpfen, sodass die Arbeit nicht stillsteht, bis Sie wieder am Schreibtisch sind.

<img src="docs/assets/readme/gif-phone.gif" alt="Das Handy zeigt zwei Aufgaben, die auf eine Entscheidung warten; Antworten öffnet den Chat" width="100%">

### Eine Karte Ihres Codes, aus dem Code gezeichnet

Gora scannt das Projekt und zeichnet Endpunkte, Dienste und Tabellen, wer wen aufruft, mit Sequenzdiagrammen. Extraktoren gibt es für Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy und Zod. Agenten lesen dieselbe Karte.

<img src="docs/assets/readme/gif-structure.gif" alt="Die Code-Karte, das Prozessraster und ein Sequenzdiagramm des Orders-Ablaufs" width="100%">

### Vorschau und Review neben dem Chat

Starten Sie den Dev-Server neben dem Chat, prüfen Sie ihn in Handy-, Tablet- und Laptop-Größe, wählen Sie ein Element und bitten Sie einen Agenten, es zu ändern. Fertige Arbeit wird übernommen; der Diff steht zum Lesen bereit, und Rückgängig stellt alles zurück.

<img src="docs/assets/readme/gif-preview.gif" alt="Das Vorschaufenster in den Größen Auto, Phone, Tablet und Laptop" width="100%">

### Automatisierungen

Führen Sie einen Prompt nach Zeitplan oder bei einem Ereignis aus, etwa bei einem neuen Commit auf dem Hauptbranch.

<img src="docs/assets/readme/gif-automations.gif" alt="Der Dialog „Neue Automatisierung“; der Auslöser wechselt von Zeitplan zu Ereignis" width="100%">

## Außerdem dabei

- **Limits an einem Ort.** Die Limit-Leiste zeigt alle Ihre Abos zusammen; ist eines voll, wechselt die Aufgabe zur nächsten Engine.
- **Design-Canvas.** Agenten zeichnen Screens, importieren per Plugin aus Figma und prüfen sie gegen ein Markenprofil.
- **Telegram.** Sprechen Sie mit Agenten und beantworten Sie ihre Fragen per Knopf. Mit Telegram Business antwortet der Bot Kunden und schickt Ihnen Lead-Karten ([docs](docs/telegram-bot.md)).
- **Agent auf Ihrem Mac (nur macOS).** Dateien, Terminal, Apps und Bildschirm, jeweils eine eigene Freigabe von Ihnen, jede Aktion protokolliert, jederzeit Stopp.
- **Plugins und MCP.** Pakete aus Skills und MCP-Servern; eigene Server, Skills und Slash-Befehle hinzufügen.
- **Arbeitsbereich.** Kalender, Finanzen, Personen, Notizen, Boards, von Agenten geteiltes Gedächtnis, ein verschlüsselter Tresor und ein Dateilaufwerk.
- **Und mehr:** Planmodus und Sub-Agenten, integriertes Terminal und Dateibetrachter, Diktierfunktion, das Kommandozeilenwerkzeug `gora` für Agenten auf dem Server, Studio für Bilder, Video und Ton.
- **12 Oberflächensprachen.** Russisch, Englisch, Deutsch, Französisch, Spanisch, Italienisch, Portugiesisch, Polnisch, Niederländisch, Ukrainisch, Tschechisch, Schwedisch. Der Web-Client lässt sich als App installieren; Android koppelt per QR-Code.

| Engine | Anbindung |
|---|---|
| Claude Code | Abo oder API-Schlüssel |
| Codex | ChatGPT-Abo oder API-Schlüssel |
| Kimi | Abo oder API-Schlüssel |
| Cursor, OpenCode, Qwen | eigene CLI |
| Beliebiger OpenAI-kompatibler Endpunkt, lokale Modelle | Ihre URL und Ihr Schlüssel |
| Eigene ACP-Agenten | ein von Ihnen konfigurierter Befehl |

## So funktioniert es

`Anfrage → Plan (≤ 50 Aufgaben, Abhängigkeiten) → Agenten parallel (je eigener Branch) → Fragen an Sie → übernehmen → Rückgängig`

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

Der Server plant, startet Agenten, hält deren Läufe am Leben, während Ihr Laptop schläft, und speichert alles in einem Profilverzeichnis (SQLite-Datenbank, Dateien, Tresor, Laufprotokolle), das Sie wie jede Datenbank sichern. Abos laufen über das offizielle Werkzeug des jeweiligen Anbieters und Ihre eigene Anmeldung; Zugangsdaten bleiben auf Ihrem Server.

## Ist Gora etwas für Sie?

**Ja, wenn** Sie für mehr als ein KI-Abo zahlen, Agenten arbeiten lassen wollen, während Ihr Laptop zu ist, und Code und Tokens auf Ihrer eigenen Maschine haben möchten.

**Noch nicht, wenn Sie wollen:**

- einen Editor mit KI-Autovervollständigung (Gora hat keinen; nutzen Sie es neben Ihrer IDE);
- Agenten in fremder Cloud ohne eigenes Hosting (Sie brauchen einen Server);
- eine iPhone-App (es gibt nur den Web-Client);
- signierte Installer (auf der Roadmap).

Gora spricht nur mit Diensten, die Sie konfigurieren: Agentenanbieter und Modell-Endpunkte mit Ihren eigenen Schlüsseln, Ihr Server und optional öffentliche CDNs, wenn Sie diese aktivieren. Die KI berührt Ihren Rechner nur über Werkzeuge, die Sie freigeben.

## Roadmap

| Wann | Was |
|---|---|
| Bis 2026-12-12 | Fertige Android-APK in Releases |
| Danach | Signierte und notarisierte macOS-Builds; signierter Windows-Installer |
| Danach | Server-Image wird mit jedem Release-Tag veröffentlicht |

Details in [ROADMAP.md](ROADMAP.md).

## Mitwirken

Pull Requests sind willkommen. Lesen Sie [CONTRIBUTING.md](CONTRIBUTING.md); externe Beiträge erfordern die Unterzeichnung des [CLA](CLA.md). Bitte beachten Sie den [Verhaltenskodex](CODE_OF_CONDUCT.md). Fehler und Ideen: [Issue eröffnen](https://github.com/coytx/gora/issues). Sicherheitsprobleme: [SECURITY.md](SECURITY.md). Coding-Agenten: [AGENTS.md](AGENTS.md).

## Lizenz

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): frei nutzbar, studierbar, veränderbar und weitergebbar. Wenn Sie Gora weitergeben oder anderen eine veränderte Version über ein Netzwerk zur Verfügung stellen, bieten Sie ihnen den Quellcode unter der AGPL an.
- **Kommerzielle Lizenz** ([COMMERCIAL.md](COMMERCIAL.md)): für proprietäre Änderungen, die Einbettung in ein geschlossenes Produkt oder das Angebot von Gora als Dienst ohne Offenlegung des Quellcodes. Kontakt: [partners@dopnex.com](mailto:partners@dopnex.com).

Teile von Gora stammen vom Apache-2.0-Projekt 1Code von 21st.dev; Hinweise stehen in [NOTICE](NOTICE). Komponenten Dritter behalten ihre eigenen Lizenzen. Die Namen und Marken Gora und der Golem gehören Coytx & Dopnex. Gora ist nicht mit Anthropic, OpenAI, Moonshot AI, Cursor oder anderen Unternehmen verbunden, deren Produkte angebunden werden können; alle Namen gehören ihren Inhabern.

---

<p align="center"><sub>Hergestellt in Armenien und Russland &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
