<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Självhostad orkestrerare för AI-kodningsagenter.</b><br>
En begäran blir en plan. Claude Code, Codex, Kimi och lokala modeller kör den parallellt på din server. Du svarar på deras frågor från telefonen och ångrar allt du inte gillar.</p>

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
  <a href="README.it.md">Italiano</a> &middot;
  <a href="README.pt.md">Português</a> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <b>Svenska</b>
</p>

<p align="center"><sub>Engelska är originalet; översättningar kan ligga efter.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="En begäran skrivs, fem uppgifter dyker upp, en agents fråga öppnas, resultatkortet visas" width="100%">
</p>

Gora är en öppen källkods-app för dator, webb och Android, uppbackad av en server som du driver själv. Du beskriver ett mål i chatten; en planerare delar upp det i upp till 50 uppgifter med beroenden; varje uppgift körs som en egen agent på en egen git-gren, 8 åt gången som standard.

- **Dina abonnemang, vilken leverantör som helst.** Claude-, ChatGPT- och Kimi-abonnemang, API-nycklar och lokala modeller sida vid sida. När ett når sin gräns fortsätter uppgiften på nästa motor i den ordning du valt.
- **Agenter frågar, du bestämmer.** En fråga kommer som ett kort på telefonen eller i Telegram. Färdigt arbete tillämpas, med Ångra med ett klick.
- **Inget lämnar din server.** Ingen analys, ingen felrapportering, ingen hostad backend. Kod, filer och tokens ligger i en enda katalog som du säkerhetskopierar.

**Status:** 0.0.x, används dagligen av skaparna, räkna med ojämnheter. Ingen iPhone-app; byggena är inte signerade.

## Snabbstart

Du behöver en Linux-maskin med SSH (en VPS eller hemmaserver) och minst ett av: ett Claude-, ChatGPT- eller Kimi-abonnemang, en API-nyckel eller en lokal modell.

1. **Installera appen.** Ladda ner den för macOS, Windows eller Linux från [Releases](https://github.com/coytx/gora/releases). Byggena är inte signerade: på macOS högerklicka och välj Öppna (eller `xattr -dr com.apple.quarantine /Applications/Gora.app`); i Windows Mer information, Kör ändå. Varje release har `SHA256SUMS` bifogad.
2. **Installera servern.** Anslut i appen till din Linux-maskin via SSH. Gora kontrollerar den, installerar Docker om det saknas, hämtar `ghcr.io/coytx/gora-server`, startar den och parkopplar, med varje steg synligt ([detaljer](deploy/installer/README.md)).
3. **Anslut en motor och skicka en begäran.** Logga in hos en leverantör eller lägg till en nyckel, öppna ett projekt och skriv vad du vill ha byggt.

<details>
<summary>Server för hand (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

Servern lyssnar bara på `127.0.0.1:4820`. Nå den via en SSH-tunnel (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard eller Tailscale, eller en omvänd proxy med TLS. Exponera aldrig port 4820 direkt.
</details>

<details>
<summary>Bygg skrivbordsappen från källkod</summary>

Kräver Node.js 22+ med npm, Python 3 (med `setuptools` från Python 3.12) och en C/C++-verktygskedja. På macOS: Xcode Command Line Tools med godkänd licens.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # valfritt: Claude Code-binär, bara för Claudes agentläge
npm run dev
```
</details>

<details>
<summary>Webb, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, sedan `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Över HTTPS installeras den som en app ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** en färdig APK kommer efter redesignen av mobilklienten. Tills dess, bygg den från [android/](android/README.md) (`npm ci`, `npm run build:apk`) och parkoppla med QR-koden som visas i skrivbordsappen.
- **Telegram:** skapa en bot hos @BotFather, klistra in token i inställningarna och parkoppla med en engångskod. Roller och kommandon: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funktioner

### En begäran, många agenter samtidigt

Planeraren skriver uppgifter med beroenden; oberoende startar tillsammans, och uppgifter som rör samma filer väntar på varandra. Varje uppgift får en egen git-gren med worktree och en egen motor: Claude Code, Codex, Kimi, en annan ACP-agent, en OpenAI-kompatibel slutpunkt eller en lokal modell.

<img src="docs/assets/readme/gif-orchestration.gif" alt="En begäran skickas, uppgifter dyker upp efter varandra, ett klick öppnar de levande stegen i en Codex-uppgift" width="100%">

### Frågor når din telefon

En agent som behöver ett beslut frågar och väntar. Frågan visas på telefonen som ett kort med svarsknappar, så arbetet står inte still tills du är tillbaka vid skrivbordet.

<img src="docs/assets/readme/gif-phone.gif" alt="Telefonen visar två uppgifter som väntar på beslut; ett tryck på Svara öppnar chatten" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Fyra telefonskärmar: projektlistan, ett projekts meny, agenter i arbete och skisserna till ett bageris webbplats" width="100%">

<sub>Den omgjorda Android-klienten: projekt, allt i ett projekt, agenter i arbete och skisser. Källkoden finns ännu inte i <code>android/</code> och gränssnittet är tills vidare på ryska.</sub>

### En karta över din kod, ritad från koden

Gora skannar projektet och ritar slutpunkter, tjänster och tabeller, vem som anropar vem, med sekvensdiagram. Det finns extraktorer för Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy och Zod. Agenterna läser samma karta.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="Kodkartan i den aktuella versionen: app, endpoints, tabeller, en extern tjänst och anropen mellan dem" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="Kodkartan, processrutnätet och ett sekvensdiagram över Orders-flödet" width="100%">

### Ritning: skärmarna ritas innan de byggs

Bredvid kartan har fliken ”Ritning” en designyta. Där ritar agenterna projektets skärmar: dator- och telefonversion sida vid sida, grupperade i sektioner och sammansatta av projektets eget UI-kit. Färger och typsnitt finns i projektets varumärke. Du kan flytta element för hand, be AI:n om en ändring och godkänna en skärm innan den blir kod.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="Till vänster en projektchatt med en agents fråga, till höger den ritade beställningssidan" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="Designytan: lager, beställningssida och kassa i dator- och telefonstorlek, projektets varumärke med färger och typsnitt" width="100%">

### Förhandsvisning och granskning bredvid chatten

Kör utvecklingsservern bredvid chatten, kontrollera den i telefon-, surfplatte- och laptopstorlek, välj ett element och be en agent ändra det. Färdigt arbete tillämpas; diffen finns där om du vill läsa den, och Ångra återställer allt.

<img src="docs/assets/readme/gif-preview.gif" alt="Förhandsvisningspanelen i storlekarna Auto, Phone, Tablet och Laptop" width="100%">

### Automatiseringar

Kör en prompt enligt schema eller vid en händelse, till exempel en ny commit på huvudgrenen.

<img src="docs/assets/readme/gif-automations.gif" alt="Dialogrutan «Ny automatisering»; utlösaren byts från schema till händelse" width="100%">

## Dessutom i paketet

- **Gränser på ett ställe.** Gränsfältet visar alla dina abonnemang tillsammans; när ett är fullt går uppgiften vidare till nästa motor.
- **Designyta.** Agenter ritar skärmar i ett kompakt scenspråk med ett kit av 29 appkomponenter, 160 ikoner och typsnittet Geist; en layoutlint, skärmbilder i ljust och mörkt läge och en kritikrunda kontrollerar varje tavla innan den visas. Redigeraren ser ut och fungerar som ett designverktyg, även på mobilen. Figma-import via ett tillägg.
- **Telegram.** Prata med agenter och svara på deras frågor med knappar. Med Telegram Business svarar boten kunder och skickar dig leadkort ([docs](docs/telegram-bot.md)).
- **Agent på din Mac (bara macOS).** Filer, terminal, appar och skärm, var och en ett separat tillstånd som du ger, varje åtgärd loggas, Stopp när som helst.
- **Tillägg och MCP på en sida.** Paket med skills och MCP-servrar med verklig serverstatus; varje installation berättar vad som hände. Lägg till egna servrar, skills och slash-kommandon.
- **Logga in med GitHub.** Anslut ditt konto i inställningarna (enhetskod, ingen token att klistra in) och skapa ett projekt direkt från ett av dina repositorier.
- **Privata projekt.** Dölj ett projekt bakom en PIN på 4–6 siffror.
- **Din egen utgående IP.** Skicka serverns utgående trafik via din egen VDS; Gora ställer in det över SSH och visar status i statusfältet.
- **Städning.** En nattlig rensning tar bort färdiga uppgifts-worktrees, stoppade containrar och föråldrade artefakter.
- **Arbetsyta.** Kalender, ekonomi, personer, anteckningar, tavlor, minne delat mellan agenter, ett krypterat valv och en fildisk.
- **Och mer:** planläge och underagenter, inbyggd terminal och filvisare, röstdiktering, ett kommandoradsverktyg `gora` för agenter på servern, Studio för bilder, video och ljud.
- **12 gränssnittsspråk.** Ryska, engelska, tyska, franska, spanska, italienska, portugisiska, polska, nederländska, ukrainska, tjeckiska, svenska. Webbklienten installeras som en app; Android parkopplas med QR-kod.

| Motor | Ansluts via |
|---|---|
| Claude Code | abonnemang eller API-nyckel |
| Codex | ChatGPT-abonnemang eller API-nyckel |
| Kimi | abonnemang eller API-nyckel |
| Cursor, OpenCode, Qwen | deras egen CLI |
| Valfri OpenAI-kompatibel slutpunkt, lokala modeller | din URL och nyckel |
| Egna ACP-agenter | ett kommando som du konfigurerar |

## Så fungerar det

`begäran → plan (≤ 50 uppgifter, beroenden) → agenter parallellt (egen gren var) → frågor till dig → tillämpa → Ångra`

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

Servern planerar, startar agenter, håller deras körningar igång medan din laptop sover och lagrar allt i en enda profilkatalog (SQLite-databas, filer, valv, körloggar) som du säkerhetskopierar som vilken databas som helst. Abonnemang fungerar via varje leverantörs officiella verktyg och din egen inloggning; inloggningsuppgifter stannar på din server.

## Är Gora något för dig?

**Ja, om** du betalar för mer än ett AI-abonnemang, vill ha agenter som arbetar medan laptopen är stängd och vill ha kod och tokens på din egen maskin.

**Inte än, om du vill ha:**

- en editor med AI-autokomplettering (Gora har ingen; använd den vid sidan av din IDE);
- agenter i någon annans moln utan att driva något själv (du behöver en server);
- en iPhone-app (det finns bara webbklienten);
- signerade installationsprogram (finns på färdplanen).

Gora pratar bara med tjänster som du konfigurerar: agentleverantörer och modellslutpunkter med dina egna nycklar, din server och valfria publika CDN:er om du aktiverar dem. AI:n rör din dator bara via verktyg som du ger den.

## Färdplan

| När | Vad |
|---|---|
| Härnäst | Färdig Android-APK i Releases, efter redesignen av mobilklienten |
| Härnäst | Signerade och notariserade macOS-byggen; signerat Windows-installationsprogram |
| Härnäst | Serverbild publiceras vid varje release-tagg |

Detaljer i [ROADMAP.md](ROADMAP.md).

## Bidra

Pull requests är välkomna. Läs [CONTRIBUTING.md](CONTRIBUTING.md); externa bidrag kräver att du signerar [CLA](CLA.md). Följ [uppförandekoden](CODE_OF_CONDUCT.md). Buggar och idéer: [öppna ett ärende](https://github.com/coytx/gora/issues). Säkerhetsproblem: [SECURITY.md](SECURITY.md). Kodningsagenter: [AGENTS.md](AGENTS.md).

## Licens

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): fri att använda, studera, ändra och dela. Om du distribuerar Gora eller låter andra använda en ändrad version över ett nätverk, erbjud dem din källkod under AGPL.
- **Kommersiell licens** ([COMMERCIAL.md](COMMERCIAL.md)): för proprietära ändringar, inbäddning i en sluten produkt eller att erbjuda Gora som tjänst utan att dela källkod. Kontakt: [partners@dopnex.com](mailto:partners@dopnex.com).

Delar av Gora härstammar från Apache-2.0-projektet 1Code av 21st.dev; meddelanden finns i [NOTICE](NOTICE). Tredjepartskomponenter behåller sina egna licenser. Namnen och märkena Gora och ormmärket tillhör Coytx & Dopnex. Gora är inte knutet till Anthropic, OpenAI, Moonshot AI, Cursor eller något annat företag vars produkt det kan ansluta till; alla namn tillhör sina ägare.

---

<p align="center"><sub>Gjort i Armenien och Ryssland &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
