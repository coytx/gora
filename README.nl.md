<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Zelf gehoste orchestrator voor AI-codeeragents.</b><br>
Eén verzoek wordt een plan. Claude Code, Codex, Kimi en lokale modellen voeren het parallel uit op je eigen server. Je beantwoordt hun vragen vanaf je telefoon en maakt alles ongedaan wat je niet bevalt.</p>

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
  <b>Nederlands</b> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>Engels is de brontekst; vertalingen kunnen achterlopen.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Een verzoek wordt getypt, vijf taken verschijnen, de vraag van een agent opent, de resultaatkaart wordt getoond" width="100%">
</p>

Gora is een opensource-app voor desktop, web en Android, gebaseerd op één server die je zelf draait. Je beschrijft een doel in de chat; een planner splitst het in maximaal 50 taken met afhankelijkheden; elke taak draait als eigen agent op een eigen git-branch, standaard 8 tegelijk.

- **Jouw abonnementen, elke aanbieder.** Claude-, ChatGPT- en Kimi-abonnementen, API-sleutels en lokale modellen naast elkaar. Bereikt er één zijn limiet, dan gaat de taak verder op de volgende engine in jouw volgorde.
- **Agenten vragen, jij beslist.** Een vraag komt als kaart op je telefoon of in Telegram. Afgerond werk wordt toegepast, met Ongedaan maken met één klik.
- **Niets verlaat je server.** Geen analytics, geen foutrapportage, geen gehoste backend. Code, bestanden en tokens staan in één map waarvan jij een back-up maakt.

**Status:** 0.0.x, dagelijks gebruikt door de makers, verwacht kleine kinken. Geen iPhone-app; builds zijn niet ondertekend.

## Snelstart

Je hebt een Linux-machine met SSH nodig (een VPS of thuisserver) en minstens één van: een Claude-, ChatGPT- of Kimi-abonnement, een API-sleutel of een lokaal model.

1. **Installeer de app.** Download hem voor macOS, Windows of Linux via [Releases](https://github.com/coytx/gora/releases). De builds zijn niet ondertekend: op macOS rechtsklik en Open (of `xattr -dr com.apple.quarantine /Applications/Gora.app`); op Windows Meer informatie, Toch uitvoeren. Elke release bevat `SHA256SUMS`.
2. **Installeer de server.** Verbind in de app via SSH met je Linux-machine. Gora controleert hem, installeert Docker als dat ontbreekt, haalt `ghcr.io/coytx/gora-server` op, start hem en koppelt, waarbij elke stap zichtbaar is ([details](deploy/installer/README.md)).
3. **Koppel een engine en stuur een verzoek.** Log in bij een aanbieder of voeg een sleutel toe, open een project en schrijf wat je gebouwd wilt hebben.

<details>
<summary>Server met de hand (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

De server luistert alleen op `127.0.0.1:4820`. Bereik hem via een SSH-tunnel (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard of Tailscale, of een reverse proxy met TLS. Stel poort 4820 nooit rechtstreeks bloot.
</details>

<details>
<summary>De desktop-app uit de broncode bouwen</summary>

Vereist Node.js 22+ met npm, Python 3 (met `setuptools` vanaf Python 3.12) en een C/C++-toolchain. Op macOS: Xcode Command Line Tools met geaccepteerde licentie.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # optioneel: Claude Code-binary, alleen voor de Claude-agentmodus
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, daarna `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Via HTTPS installeert hij als app ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** een kant-en-klare APK komt na de herontwerp van de mobiele client. Bouw hem tot die tijd zelf uit [android/](android/README.md) (`npm ci`, `npm run build:apk`) en koppel met de QR-code uit de desktop-app.
- **Telegram:** maak een bot aan bij @BotFather, plak de token in de instellingen en koppel met een eenmalige code. Rollen en commando's: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Functies

### Eén verzoek, veel agenten tegelijk

De planner schrijft taken met afhankelijkheden; onafhankelijke taken starten samen, en taken die dezelfde bestanden raken wachten op elkaar. Elke taak krijgt een eigen git-branch met worktree en een eigen engine: Claude Code, Codex, Kimi, een andere ACP-agent, een OpenAI-compatibel eindpunt of een lokaal model.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Een verzoek wordt verstuurd, taken verschijnen na elkaar, een klik opent de live stappen van een Codex-taak" width="100%">

### Vragen bereiken je telefoon

Een agent die een beslissing nodig heeft, vraagt en wacht. De vraag verschijnt op de telefoon als kaart met antwoordknoppen, zodat het werk niet stilstaat tot je weer achter je bureau zit.

<img src="docs/assets/readme/gif-phone.gif" alt="De telefoon toont twee taken die op een beslissing wachten; tikken op Antwoorden opent de chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Vier telefoonschermen: projectenlijst, projectmenu, agents aan het werk en de mockups van een bakkerijsite" width="100%">

<sub>De vernieuwde Android-client: projecten, alles binnen een project, agents aan het werk en mockups. De broncode staat nog niet in <code>android/</code> en de interface is voorlopig in het Russisch.</sub>

### Een kaart van je code, getekend uit de code

Gora scant het project en tekent endpoints, services en tabellen, wie wie aanroept, met sequentiediagrammen. Er zijn extractors voor Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy en Zod. Agenten lezen dezelfde kaart.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="De codekaart in de huidige versie: app, endpoints, tabellen, een externe dienst en de aanroepen ertussen" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="De codekaart, het procesraster en een sequentiediagram van de Orders-flow" width="100%">

### Blauwdruk: eerst de schermen ontwerpen, dan bouwen

Naast de kaart bevat het tabblad ‘Blauwdruk’ een ontwerpcanvas. Agents tekenen daar de schermen van een project: desktop- en telefoonversie naast elkaar, gegroepeerd in secties en opgebouwd uit de UI-kit van het project zelf. Kleuren en lettertypen staan in het merk van het project. Je kunt elementen met de hand verplaatsen, de AI om een wijziging vragen en een scherm goedkeuren voordat het code wordt.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="Links een projectchat met de vraag van een agent, rechts de getekende bestelpagina" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="Het ontwerpcanvas: lagen, bestelpagina en afrekenen in desktop- en telefoonformaat, het projectmerk met kleuren en lettertypen" width="100%">

### Voorbeeld en review naast de chat

Draai de dev-server naast de chat, bekijk hem op telefoon-, tablet- en laptopformaat, kies een element en vraag een agent het te wijzigen. Afgerond werk wordt toegepast; de diff staat klaar als je hem wilt lezen, en Ongedaan maken draait het terug.

<img src="docs/assets/readme/gif-preview.gif" alt="Het voorbeeldpaneel in de formaten Auto, Phone, Tablet en Laptop" width="100%">

### Automatiseringen

Voer een prompt uit op een schema of bij een gebeurtenis, bijvoorbeeld een nieuwe commit op de hoofdbranch.

<img src="docs/assets/readme/gif-automations.gif" alt="Het dialoogvenster «Nieuwe automatisering»; de trigger wisselt van schema naar gebeurtenis" width="100%">

## Ook in de doos

- **Limieten op één plek.** De limietbalk toont al je abonnementen samen; is er één vol, dan gaat de taak naar de volgende engine.
- **Ontwerpcanvas.** Agenten tekenen schermen in een compacte scènetaal met een kit van 29 app-componenten, 160 iconen en het lettertype Geist; een layoutlint, screenshots in licht en donker en een criticus-ronde controleren elk bord voordat het getoond wordt. De editor ziet er uit en werkt als een ontwerptool, ook op een telefoon. Figma-import via een plug-in.
- **Telegram.** Praat met agenten en beantwoord hun vragen met knoppen. Met Telegram Business beantwoordt de bot klanten en stuurt hij je leadkaarten ([docs](docs/telegram-bot.md)).
- **Agent op je Mac (alleen macOS).** Bestanden, terminal, apps en scherm, elk een aparte toestemming die jij geeft, elke actie gelogd, Stop op elk moment.
- **Plug-ins en MCP op één pagina.** Bundels van skills en MCP-servers met echte serverstatus; elke installatie meldt wat er gebeurd is. Voeg je eigen servers, skills en slash-commando's toe.
- **Inloggen met GitHub.** Koppel je account in de instellingen (apparaatcode, geen token om te plakken) en maak een project direct vanuit een van je repositories.
- **Privéprojecten.** Verberg een project achter een pincode van 4–6 cijfers.
- **Je eigen uitgaande IP.** Stuur het uitgaande verkeer van de server via je eigen VDS; Gora richt dat in via SSH en toont de status in de statusbalk.
- **Opruimen.** Een nachtelijke opruimronde verwijdert afgeronde taak-worktrees, gestopte containers en verouderde artefacten.
- **Werkruimte.** Agenda, financiën, mensen, notities, borden, geheugen gedeeld door agenten, een versleutelde kluis en een bestandsschijf.
- **En meer:** planmodus en subagenten, ingebouwde terminal en bestandsviewer, spraakdictatie, een `gora`-opdrachtregeltool voor agenten op de server, Studio voor beeld, video en geluid.
- **12 interfacetalen.** Russisch, Engels, Duits, Frans, Spaans, Italiaans, Portugees, Pools, Nederlands, Oekraïens, Tsjechisch, Zweeds. De webclient installeert als app; Android koppelt met een QR-code.

| Engine | Koppeling via |
|---|---|
| Claude Code | abonnement of API-sleutel |
| Codex | ChatGPT-abonnement of API-sleutel |
| Kimi | abonnement of API-sleutel |
| Cursor, OpenCode, Qwen | hun eigen CLI |
| Elk OpenAI-compatibel eindpunt, lokale modellen | jouw URL en sleutel |
| Eigen ACP-agenten | een opdracht die jij instelt |

## Hoe het werkt

`verzoek → plan (≤ 50 taken, afhankelijkheden) → agenten parallel (elk een eigen branch) → vragen aan jou → toepassen → Ongedaan maken`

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

De server plant, start agenten, houdt hun runs gaande terwijl je laptop slaapt en bewaart alles in één profielmap (SQLite-database, bestanden, kluis, runlogs) waarvan je een back-up maakt zoals van elke database. Abonnementen werken via de officiële tool van elke aanbieder en je eigen login; inloggegevens blijven op je server.

## Is Gora iets voor jou?

**Ja, als** je voor meer dan één AI-abonnement betaalt, agenten wilt laten werken terwijl je laptop dicht is en code en tokens op je eigen machine wilt houden.

**Nog niet, als je wilt:**

- een editor met AI-autocomplete (Gora heeft die niet; gebruik het naast je IDE);
- agenten in andermans cloud zonder zelf iets te hosten (je hebt een server nodig);
- een iPhone-app (er is alleen de webclient);
- ondertekende installers (staan op de roadmap).

Gora praat alleen met diensten die jij instelt: agentaanbieders en modeleindpunten met je eigen sleutels, je server en optionele openbare CDN's als je die inschakelt. De AI raakt je computer alleen aan via tools die jij toestaat.

## FAQ

### Wat gebeurt er als twee agents hetzelfde bestand aanraken?

Gora probeert te voorkomen dat ze dat tegelijk doen. Wanneer de hoofdagent een taak aanmaakt, geeft hij de paden op die de taak mag wijzigen (`scopePaths`). Overlapt een nieuwe schrijvende taak met een actieve (hetzelfde bestand, of een pad binnen de map van de ander), dan zet Gora hem automatisch achter de eerdere, en hij start zelf zodra die klaar is. Planningstaken die alleen lezen worden nooit opgehouden, en een taak die op jouw antwoord wacht blokkeert niemand.

De grenzen: dit werkt op de paden die de hoofdagent heeft opgegeven, op bestands- en mapniveau, niet per regel. Gora kijkt niet wat een agent werkelijk bewerkt, dus een niet-opgegeven wijziging wordt hier niet opgemerkt. Het is ook geen globale planner: een nieuwe taak wordt vergeleken met de al actieve taken in dezelfde projectchat. Wordt een plan door te brede paden bijna sequentieel, dan meldt Gora dat aan de hoofdagent, die de paden moet versmallen of gedeelde bestanden in één taak moet onderbrengen.

### En als hetzelfde bestand toch op twee plekken verandert?

Het conflict komt boven wanneer afgerond werk in de hoofdbranch wordt samengevoegd. Gora voegt per project één taak tegelijk samen, in de volgorde waarin ze klaar zijn. Geeft een merge een conflict, dan wordt die afgebroken (de hoofdbranch blijft onaangeroerd) en wordt de agent van de taak één keer gevraagd de huidige hoofdbranch in zijn kopie te mergen, elke overlap op te lossen met behoud van beide bedoelingen, zijn controles opnieuw te draaien en opnieuw klaar te melden. Daarna voegt Gora het werk zelf opnieuw samen. Een mens is niet nodig; lukt het de agent niet, dan toont de kaart de conflicterende bestanden en wordt de hoofdchat op de hoogte gesteld.

### Wie controleert het werk voordat het op main landt? Wordt het gecombineerde resultaat getest?

Elke taakagent draait zijn eigen controles in zijn eigen worktree voordat hij klaar meldt (typecheck, tests, wat het project in `.gora/checks.yaml` definieert). De controles lopen via een register dat de invoer een vingerafdruk geeft: een geslaagde controle wordt niet herhaald zolang de invoer niet verandert, en een mislukking wordt nooit gecachet.

Het testen van het gecombineerde resultaat van meerdere taken vóór de automatische merge (een merge-wachtrij die je tests draait op de som van de wijzigingen en incompatibele API's vangt) komt in een van de komende updates. Tot dan kan een merge die tekstueel schoon maar inhoudelijk incompatibel is op main belanden. Wat er nu is: de hoofdagent moet na de helpers zelf de controles draaien en de integratie herstellen; taken met `dependsOn` starten met het afgeronde werk van hun voorgangers al samengevoegd; elke automatische merge is een eigen commit met een knop "Ongedaan maken". Een project kan ook op handmatige modus worden gezet, waarbij je elk resultaat zelf bekijkt en accepteert.

### En migraties en gedeelde bestanden die "van niemand" zijn?

Er is geen aparte migratievergrendeling. Dezelfde mechanismen gelden: geef de migratiemap op in de scope van de taak die er eigenaar van is, en taken die haar ook opgeven komen erachter in de wachtrij. Breekt je eigen wijziging een test of fixture buiten je scope (bijvoorbeeld een controle op de "laatste migratie"), dan moet de agent dat met de kleinst mogelijke aanpassing herstellen en in zijn rapport vermelden in plaats van te stoppen om te vragen. Vragen over geld, verwijderen, publiceren, inloggegevens en alles wat onomkeerbaar is gaan nog steeds naar jou.

### Moet ik handmatig rebasen?

Nee. Afgerond werk wordt automatisch in de hoofdbranch gemerged (merge, geen rebase), als een eigen commit die "Ongedaan maken" exact terugdraait. Heeft je hoofdmap niet-opgeslagen wijzigingen, dan merget Gora ernaast en raakt nooit de bestanden aan die je bewerkt; verandert het werk precies die bestanden, dan wacht het tot je opslaat. Alleen projecten in handmatige modus vragen dat je op accepteren klikt.

### Delen worktrees poorten en databases?

Bestanden niet: elke taak heeft zijn eigen git-worktree. De runtime is voorlopig nog gedeeld: agents op een server gebruiken een rootless Docker-daemon en publiceren testpoorten uit één bereik (standaard 20000-20999). Een eigen poortblok en een wegwerpdatabase per taak komen in toekomstige updates. Agents moeten hun compose-projecten een naam geven, geheugenlimieten instellen, geen vaste poorten gebruiken en hun containers afsluiten als ze klaar zijn. Zware jobs lopen via een gedeelde wachtrij zodat ze het geheugen niet opslokken, containers kunnen het label `gora.task` dragen en worden verwijderd wanneer hun taak eindigt, en een opruimer stopt containers die ouder zijn dan 24 uur.

### Hoe voorkom je in het algemeen dat worktrees elkaar in de weg zitten?

Een eigen worktree en branch per taak, gescheiden scopes, automatische volgorde bij overlap, helpers die in andermans map geen git draaien of pakketten installeren, één merge tegelijk per project en resourcelimieten voor de processen van agents. Al het andere is het werk van de hoofdagent bij het opdelen van de taken.

### Klopt het dat "wachtrijen lastiger zijn dan parallellisme"? Ben ik de halve dag kwijt aan conflicten?

De wachtrij is inderdaad het lastige deel, en Gora dekt het gewone geval: overlap van opgegeven scopes wordt een volgorde. Hoe goed dat werkt hangt af van hoe het werk is opgedeeld, daarom moet de hoofdagent veel kleine taken met gescheiden paden verkiezen, `dependsOn` alleen gebruiken als een taak echt de uitkomst van zijn voorganger leest (een afhankelijke taak wacht op de hele keten) en eerst een gedeelde contracttaak doen. In de praktijk gaan conflicten terug naar de agent die ze veroorzaakte, niet naar jou.

### Waar draaien de agents? Moet ik de server in de gaten houden?

Op een server van jezelf (Linux, Docker). Het installatieprogramma zet de Gora-server op, en een optioneel hostscript richt een rootless Docker-daemon voor de agents in, met geheugen- en CPU-plafonds en de genoemde opruimer. Vóór een serverupdate gaat Gora in drain-modus: lopende taken slaan hun werk op in een WIP-commit en pauzeren, er start niets nieuws, en na de herstart gaan de taken vanzelf verder. De telefoon-app en de desktop verbinden weer met dezelfde server.

### Zijn de installers ondertekend? Is zelf hosten veilig?

Gedeeltelijk. De updates zelf worden geverifieerd: elke release bevat een met Ed25519 ondertekend manifest, de app controleert de handtekening met een ingebouwde sleutel en daarna de sha256 en grootte van de download voordat er iets wordt geïnstalleerd. De installers zijn nog niet ondertekend met Apple- of Windows-certificaten. macOS-builds uit de CI zijn ad-hoc ondertekend (zonder Apple Developer ID), dus Gatekeeper vraagt je de eerste start te bevestigen. Windows-builds zijn niet ondertekend en SmartScreen waarschuwt; automatische updates op Windows staan standaard uit en zijn niet getest op een echte Windows-machine. De server draait als container: pin de image op digest in het installatieprogramma en controleer de `SHA256SUMS` van een release als je die handmatig downloadt. Het ondertekenen van de installers met Apple- en Windows-certificaten en het ondertekenen van de serverimage komen in toekomstige updates.

### Mythes

**"De halve dag gaat op aan conflicten."** Conflicten worden automatisch opgelost door de agent die de taak bezit, en pas nadat Gora taken met overlappende opgegeven scopes al in een volgorde heeft gezet. Logische conflicten die een tekstuele merge niet ziet, worden gedekt door de merge-wachtrij die het gecombineerde resultaat test, gepland voor de komende updates; tot dan is het antwoord "Ongedaan maken" en een betere opdeling, geen handmatige rebase.

**"Multi-agent is lege praat als je niet tegelijk één bestand kunt bewerken."** Gora probeert helemaal niet twee agents tegelijk in hetzelfde bestand te laten schrijven. Het zet ze in een wachtrij, wat goedkoper en veiliger is dan twee live bewerkingen samenvoegen: parallel gaat het werk aan onafhankelijke bestanden, en gedeelde bestanden gaan na elkaar.

## Roadmap

| Wanneer | Wat |
|---|---|
| Daarna | Kant-en-klare Android-APK in Releases, na het herontwerp van de mobiele client |
| Daarna | Ondertekende en genotariseerde macOS-builds; ondertekende Windows-installer |
| Daarna | Serverimage gepubliceerd bij elke release-tag |
| Daarna | Merge-wachtrij die de gecombineerde wijzigingen test vóór de automatische merge |
| Daarna | Eigen poortblok en wegwerpdatabase per taak |
| Daarna | Ondertekende serverimage |

Details in [ROADMAP.md](ROADMAP.md).

## Bijdragen

Pull requests zijn welkom. Lees [CONTRIBUTING.md](CONTRIBUTING.md); externe bijdragen vereisen ondertekening van de [CLA](CLA.md). Volg de [Gedragscode](CODE_OF_CONDUCT.md). Bugs en ideeën: [open een issue](https://github.com/coytx/gora/issues). Beveiligingsproblemen: [SECURITY.md](SECURITY.md). Codeeragents: [AGENTS.md](AGENTS.md).

## Licentie

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): vrij te gebruiken, bestuderen, wijzigen en delen. Als je Gora verspreidt of anderen via een netwerk een gewijzigde versie laat gebruiken, bied hun dan je broncode aan onder de AGPL.
- **Commerciële licentie** ([COMMERCIAL.md](COMMERCIAL.md)): voor eigen wijzigingen, inbedding in een gesloten product of het aanbieden van Gora als dienst zonder broncode te delen. Contact: [partners@dopnex.com](mailto:partners@dopnex.com).

Delen van Gora zijn afgeleid van het Apache-2.0-project 1Code van 21st.dev; vermeldingen staan in [NOTICE](NOTICE). Onderdelen van derden behouden hun eigen licenties. De namen en merken Gora en het slangenmerk zijn van Coytx & Dopnex. Gora is niet verbonden aan Anthropic, OpenAI, Moonshot AI, Cursor of een ander bedrijf wiens product het kan koppelen; alle namen zijn van hun eigenaren.

---

<p align="center"><sub>Gemaakt in Armenië en Rusland &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
