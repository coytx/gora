<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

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
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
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
- **Android:** eine fertige APK kommt nach dem Redesign des mobilen Clients. Bis dahin bauen Sie sie aus [android/](android/README.md) (`npm ci`, `npm run build:apk`) und koppeln per QR-Code aus der Desktop-App.
- **Telegram:** Bot bei @BotFather anlegen, Token in den Einstellungen einfügen und per Einmalcode koppeln. Rollen und Befehle: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funktionen

### Eine Anfrage, viele Agenten gleichzeitig

Der Planer schreibt Aufgaben mit Abhängigkeiten; unabhängige starten gemeinsam, Aufgaben, die dieselben Dateien berühren, warten aufeinander. Jede Aufgabe bekommt einen eigenen Git-Branch samt Worktree und eine eigene Engine: Claude Code, Codex, Kimi, einen anderen ACP-Agenten, einen OpenAI-kompatiblen Endpunkt oder ein lokales Modell.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Eine Anfrage wird gesendet, Aufgaben erscheinen nacheinander, ein Klick öffnet die Live-Schritte einer Codex-Aufgabe" width="100%">

### Fragen erreichen Ihr Handy

Ein Agent, der eine Entscheidung braucht, fragt und wartet. Die Frage erscheint auf dem Handy als Karte mit Antwortknöpfen, sodass die Arbeit nicht stillsteht, bis Sie wieder am Schreibtisch sind.

<img src="docs/assets/readme/gif-phone.gif" alt="Das Handy zeigt zwei Aufgaben, die auf eine Entscheidung warten; Antworten öffnet den Chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Vier Handybildschirme: Projektliste, Projektmenü, arbeitende Agenten und die Entwürfe einer Bäckerei-Website" width="100%">

<sub>Der neu gestaltete Android-Client: Projekte, alles innerhalb eines Projekts, arbeitende Agenten und Entwürfe. Sein Quellcode liegt noch nicht in <code>android/</code>, und die Oberfläche ist vorerst auf Russisch.</sub>

### Eine Karte Ihres Codes, aus dem Code gezeichnet

Gora scannt das Projekt und zeichnet Endpunkte, Dienste und Tabellen, wer wen aufruft, mit Sequenzdiagrammen. Extraktoren gibt es für Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy und Zod. Agenten lesen dieselbe Karte.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="Die Code-Karte der aktuellen Version: App, Endpunkte, Tabellen, ein externer Dienst und die Aufrufe dazwischen" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="Die Code-Karte, das Prozessraster und ein Sequenzdiagramm des Orders-Ablaufs" width="100%">

### Bauplan: erst die Bildschirme entwerfen, dann bauen

Der Tab „Bauplan“ enthält neben der Karte eine Design-Leinwand. Dort zeichnen Agenten die Bildschirme eines Projekts: Desktop- und Handyversion nebeneinander, in Abschnitte gruppiert und aus dem UI-Kit des Projekts zusammengesetzt. Farben und Schriften liegen in der Marke des Projekts. Sie können Elemente von Hand verschieben, die KI um eine Änderung bitten und einen Bildschirm freigeben, bevor daraus Code wird.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="Links ein Projektchat mit der Frage eines Agenten, rechts die gezeichnete Bestellseite" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="Die Design-Leinwand: Ebenen, Bestellseite und Kasse in Desktop- und Handygröße, die Projektmarke mit Farben und Schriften" width="100%">

### Vorschau und Review neben dem Chat

Starten Sie den Dev-Server neben dem Chat, prüfen Sie ihn in Handy-, Tablet- und Laptop-Größe, wählen Sie ein Element und bitten Sie einen Agenten, es zu ändern. Fertige Arbeit wird übernommen; der Diff steht zum Lesen bereit, und Rückgängig stellt alles zurück.

<img src="docs/assets/readme/gif-preview.gif" alt="Das Vorschaufenster in den Größen Auto, Phone, Tablet und Laptop" width="100%">

### Automatisierungen

Führen Sie einen Prompt nach Zeitplan oder bei einem Ereignis aus, etwa bei einem neuen Commit auf dem Hauptbranch.

<img src="docs/assets/readme/gif-automations.gif" alt="Der Dialog „Neue Automatisierung“; der Auslöser wechselt von Zeitplan zu Ereignis" width="100%">

## Außerdem dabei

- **Limits an einem Ort.** Die Limit-Leiste zeigt alle Ihre Abos zusammen; ist eines voll, wechselt die Aufgabe zur nächsten Engine.
- **Design-Canvas.** Agenten zeichnen Screens in einer kompakten Szenensprache mit einem Kit aus 29 App-Komponenten, 160 Icons und der Schrift Geist; Layout-Lint, Screenshots in Hell und Dunkel und ein Kritiker-Durchlauf prüfen jedes Board, bevor es gezeigt wird. Der Editor sieht aus und funktioniert wie ein Design-Tool, auch auf dem Handy. Figma-Import per Plugin.
- **Telegram.** Sprechen Sie mit Agenten und beantworten Sie ihre Fragen per Knopf. Mit Telegram Business antwortet der Bot Kunden und schickt Ihnen Lead-Karten ([docs](docs/telegram-bot.md)).
- **Agent auf Ihrem Mac (nur macOS).** Dateien, Terminal, Apps und Bildschirm, jeweils eine eigene Freigabe von Ihnen, jede Aktion protokolliert, jederzeit Stopp.
- **Plugins und MCP auf einer Seite.** Pakete aus Skills und MCP-Servern mit echtem Serverstatus; jede Installation sagt, was passiert ist. Eigene Server, Skills und Slash-Befehle hinzufügen.
- **Anmeldung mit GitHub.** Verbinden Sie Ihr Konto in den Einstellungen (Gerätecode, kein Token einzufügen) und legen Sie ein Projekt direkt aus einem Ihrer Repositories an.
- **Private Projekte.** Verbergen Sie ein Projekt hinter einer 4–6-stelligen PIN.
- **Eigene Exit-IP.** Leiten Sie den ausgehenden Verkehr des Servers über Ihren eigenen VDS; Gora richtet das per SSH ein und zeigt den Status in der Statusleiste.
- **Aufräumen.** Eine nächtliche Bereinigung entfernt fertige Aufgaben-Worktrees, gestoppte Container und veraltete Artefakte.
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

## FAQ

### Was passiert, wenn zwei Agenten dieselbe Datei anfassen?

Gora versucht zu verhindern, dass sie das gleichzeitig tun. Wenn der Hauptagent eine Aufgabe anlegt, gibt er die Pfade an, die sie ändern darf (`scopePaths`). Überschneidet sich eine neue schreibende Aufgabe mit einer aktiven (dieselbe Datei oder ein Pfad innerhalb des anderen Ordners), reiht Gora sie automatisch hinter die frühere ein, und sie startet von selbst, sobald diese fertig ist. Reine Lese- und Planaufgaben werden nie aufgehalten, und eine Aufgabe, die auf Ihre Antwort wartet, blockiert niemanden.

Die Grenzen: Das funktioniert über die vom Hauptagenten angegebenen Pfade, auf Datei- und Ordnerebene, nicht zeilenweise. Gora beobachtet nicht, was ein Agent tatsächlich bearbeitet; eine nicht angegebene Änderung wird hier also nicht erkannt. Es ist auch kein globaler Scheduler: Eine neue Aufgabe wird nur mit den bereits aktiven Aufgaben desselben Projekt-Chats abgeglichen. Wird ein Plan wegen breiter Pfade fast sequenziell, meldet Gora das dem Hauptagenten, der die Pfade eingrenzen oder gemeinsame Dateien in einer Aufgabe bündeln soll.

### Und wenn dieselbe Datei trotzdem an zwei Stellen geändert wird?

Der Konflikt zeigt sich beim Übernehmen der fertigen Arbeit in den Hauptzweig. Gora übernimmt pro Projekt jeweils eine Aufgabe, in der Reihenfolge der Fertigstellung. Bei einem Konflikt wird der Merge abgebrochen (der Hauptzweig bleibt unberührt), und der Agent der Aufgabe wird einmal gebeten, den aktuellen Hauptzweig in seine Kopie zu mergen, alle Überschneidungen unter Wahrung beider Absichten aufzulösen, seine Prüfungen erneut laufen zu lassen und erneut Fertig zu melden. Danach übernimmt Gora die Arbeit selbst noch einmal. Ein Mensch ist nicht nötig; schafft der Agent es nicht, zeigt die Karte die betroffenen Dateien, und der Hauptchat wird benachrichtigt.

### Wer prüft die Arbeit, bevor sie auf main landet? Wird das kombinierte Ergebnis getestet?

Jeder Aufgaben-Agent führt vor der Fertigmeldung seine Prüfungen in seinem eigenen Worktree aus (Typecheck, Tests, was auch immer das Projekt in `.gora/checks.yaml` definiert). Die Prüfungen laufen über ein Register, das die Eingaben per Fingerabdruck erfasst: Eine bestandene Prüfung wird nicht wiederholt, solange sich ihre Eingaben nicht ändern, und ein Fehlschlag wird nie zwischengespeichert.

Das Testen des kombinierten Ergebnisses mehrerer Aufgaben vor dem automatischen Merge (eine Merge-Queue, die Ihre Tests auf der Summe der Änderungen ausführt und inkompatible APIs findet) kommt in einem der nächsten Updates. Bis dahin gibt es stattdessen: Der Hauptagent soll nach den Helfern selbst die Prüfungen laufen lassen und die Integration reparieren; Aufgaben mit `dependsOn` starten mit der bereits eingemergten fertigen Arbeit ihrer Vorgänger; jede automatische Übernahme ist ein eigener Commit mit einer Rückgängig-Schaltfläche. Ein Projekt lässt sich außerdem auf manuellen Modus umstellen, in dem Sie jedes Ergebnis selbst prüfen und annehmen.

### Und Migrationen und gemeinsame Dateien, die „niemandem gehören“?

Eine eigene Migrationssperre gibt es nicht. Es gelten dieselben Mechanismen: Tragen Sie den Migrationsordner in den Bereich der Aufgabe ein, der er gehört, dann reihen sich Aufgaben, die ihn ebenfalls angeben, dahinter ein. Bricht Ihre eigene Änderung einen Test oder ein Fixture außerhalb Ihres Bereichs (etwa eine Prüfung der „letzten Migration“), soll der Agent das mit der kleinstmöglichen Änderung beheben und im Bericht auflisten, statt nachzufragen. Fragen zu Geld, Löschen, Veröffentlichen, Zugangsdaten und allem Unumkehrbaren gehen weiterhin an Sie.

### Muss ich von Hand rebasen?

Nein. Fertige Arbeit wird automatisch in den Hauptzweig gemergt (Merge, kein Rebase), als eigener Commit, den „Rückgängig“ genau zurücknimmt. Hat Ihr Hauptordner ungespeicherte Änderungen, mergt Gora daneben und berührt nie die Dateien, die Sie gerade bearbeiten; ändert die Arbeit genau diese Dateien, wartet sie, bis Sie speichern. Nur Projekte im manuellen Modus verlangen, dass Sie auf „Annehmen“ klicken.

### Teilen sich Worktrees Ports und Datenbanken?

Dateien nicht: Jede Aufgabe hat ihren eigenen Git-Worktree. Die Laufzeitumgebung ist vorerst noch gemeinsam: Agenten auf einem Server nutzen einen Rootless-Docker-Daemon und veröffentlichen Test-Ports aus einem Bereich (standardmäßig 20000-20999). Ein eigener Port-Block und eine Wegwerf-Datenbank pro Aufgabe kommen in künftigen Updates. Die Agenten sollen ihre Compose-Projekte benennen, Speichergrenzen setzen, keine festen Ports belegen und ihre Container am Ende herunterfahren. Schwere Jobs laufen über eine gemeinsame Warteschlange, damit sie den Speicher nicht aufbrauchen, Container können das Label `gora.task` tragen und werden entfernt, wenn ihre Aufgabe endet, und ein Aufräumer stoppt Container, die älter als 24 Stunden sind.

### Wie verhindert man allgemein, dass Worktrees sich in die Quere kommen?

Eigener Worktree und Branch pro Aufgabe, getrennte Bereiche, automatische Reihenfolge bei Überschneidung, Helfer, die in fremden Ordnern weder Git ausführen noch Pakete installieren, eine Übernahme gleichzeitig pro Projekt und Ressourcengrenzen für die Prozesse der Agenten. Alles darüber hinaus ist Aufgabe des Hauptagenten beim Aufteilen der Arbeit.

### Stimmt es, dass „Queueing schwerer ist als Parallelität“? Löse ich den halben Tag Konflikte auf?

Das Queueing ist tatsächlich der schwierige Teil, und Gora deckt den Normalfall ab: Eine Überschneidung der angegebenen Bereiche wird zur Reihenfolge. Wie gut das funktioniert, hängt von der Aufteilung ab; deshalb soll der Hauptagent viele kleine Aufgaben mit getrennten Pfaden bevorzugen, `dependsOn` nur nutzen, wenn eine Aufgabe wirklich das Ergebnis ihres Vorgängers liest (eine abhängige Aufgabe wartet auf die ganze Kette), und zuerst eine gemeinsame Vertragsaufgabe erledigen. In der Praxis gehen Konflikte an den Agenten zurück, der sie verursacht hat, nicht an Sie.

### Wo laufen die Agenten? Muss ich den Server betreuen?

Auf einem Server, den Sie besitzen (Linux, Docker). Der Installer richtet den Gora-Server ein, und ein optionales Host-Skript richtet einen Rootless-Docker-Daemon für die Agenten ein, mit Speicher- und CPU-Obergrenzen und dem erwähnten Aufräumer. Vor einem Server-Update schaltet Gora in den Drain-Modus: Laufende Aufgaben sichern ihre Arbeit in einem WIP-Commit und pausieren, nichts Neues startet, und nach dem Neustart laufen die Aufgaben von selbst weiter. Die Handy-App und der Desktop verbinden sich wieder mit demselben Server.

### Sind die Installer signiert? Ist Self-Hosting sicher?

Teilweise. Die Updates selbst werden geprüft: Jedes Release enthält ein mit Ed25519 signiertes Manifest, die App prüft die Signatur gegen einen eingebauten Schlüssel und danach SHA-256 und Größe des Downloads, bevor sie etwas installiert. Die Installer sind aber noch nicht mit Apple- oder Windows-Zertifikaten signiert. macOS-Builds aus der CI sind ad-hoc signiert (ohne Apple Developer ID), daher bittet Gatekeeper beim ersten Start um Bestätigung. Windows-Builds sind unsigniert, SmartScreen warnt; automatische Updates sind unter Windows standardmäßig aus und wurden nicht auf einem echten Windows-Rechner getestet. Der Server läuft als Container: Fixieren Sie das Image im Installer per Digest und prüfen Sie die `SHA256SUMS` eines Releases, wenn Sie es manuell herunterladen. Die Signierung der Installer mit Apple- und Windows-Zertifikaten sowie die Signierung des Server-Images kommen in künftigen Updates.

### Mythen

**„Der halbe Tag geht für Konflikte drauf.“** Konflikte löst der Agent der Aufgabe automatisch, und zwar erst, nachdem Gora Aufgaben mit überschneidenden Bereichen bereits in eine Reihenfolge gebracht hat. Logische Konflikte, die ein textueller Merge nicht sieht, fängt die Merge-Queue mit Test des kombinierten Ergebnisses ab, die in den nächsten Updates kommt; bis dahin lautet die Antwort „Rückgängig“ und eine bessere Aufteilung, nicht manuelles Rebasen.

**„Multi-Agent ist leeres Gerede, wenn man nicht gleichzeitig eine Datei bearbeiten kann.“** Gora versucht gar nicht, zwei Agenten gleichzeitig in dieselbe Datei schreiben zu lassen. Es reiht sie ein, was billiger und sicherer ist als das Zusammenführen zweier laufender Änderungen: Parallel läuft die Arbeit an unabhängigen Dateien, gemeinsame Dateien kommen nacheinander.

## Roadmap

| Wann | Was |
|---|---|
| Danach | Fertige Android-APK in Releases, nach dem Redesign des mobilen Clients |
| Danach | Signierte und notarisierte macOS-Builds; signierter Windows-Installer |
| Danach | Server-Image wird mit jedem Release-Tag veröffentlicht |
| Danach | Merge-Queue, die die kombinierten Änderungen vor dem automatischen Merge testet |
| Danach | Eigener Port-Block und Wegwerf-Datenbank pro Aufgabe |
| Danach | Signiertes Server-Image |

Details in [ROADMAP.md](ROADMAP.md).

## Mitwirken

Pull Requests sind willkommen. Lesen Sie [CONTRIBUTING.md](CONTRIBUTING.md); externe Beiträge erfordern die Unterzeichnung des [CLA](CLA.md). Bitte beachten Sie den [Verhaltenskodex](CODE_OF_CONDUCT.md). Fehler und Ideen: [Issue eröffnen](https://github.com/coytx/gora/issues). Sicherheitsprobleme: [SECURITY.md](SECURITY.md). Coding-Agenten: [AGENTS.md](AGENTS.md).

## Lizenz

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): frei nutzbar, studierbar, veränderbar und weitergebbar. Wenn Sie Gora weitergeben oder anderen eine veränderte Version über ein Netzwerk zur Verfügung stellen, bieten Sie ihnen den Quellcode unter der AGPL an.
- **Kommerzielle Lizenz** ([COMMERCIAL.md](COMMERCIAL.md)): für proprietäre Änderungen, die Einbettung in ein geschlossenes Produkt oder das Angebot von Gora als Dienst ohne Offenlegung des Quellcodes. Kontakt: [partners@dopnex.com](mailto:partners@dopnex.com).

Teile von Gora stammen vom Apache-2.0-Projekt 1Code von 21st.dev; Hinweise stehen in [NOTICE](NOTICE). Komponenten Dritter behalten ihre eigenen Lizenzen. Die Namen und Marken Gora und die Schlangenmarke gehören Coytx & Dopnex. Gora ist nicht mit Anthropic, OpenAI, Moonshot AI, Cursor oder anderen Unternehmen verbunden, deren Produkte angebunden werden können; alle Namen gehören ihren Inhabern.

---

<p align="center"><sub>Hergestellt in Armenien und Russland &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
