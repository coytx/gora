<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Vlastní orchestrátor AI programovacích agentů.</b><br>
Jeden požadavek se změní na plán. Claude Code, Codex, Kimi a lokální modely ho provedou paralelně na vašem serveru. Na jejich otázky odpovídáte z telefonu a cokoli, co se vám nelíbí, vrátíte zpět.</p>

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
  <b>Čeština</b> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>Angličtina je výchozí verze; překlady mohou zaostávat.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Píše se požadavek, objeví se pět úkolů, otevře se otázka agenta, zobrazí se karta s výsledkem" width="100%">
</p>

Gora je open-source aplikace pro desktop, web a Android opřená o jeden server, který si provozujete sami. Cíl popíšete v chatu; plánovač ho rozdělí na až 50 úkolů se závislostmi; každý úkol běží jako samostatný agent na vlastní větvi gitu, ve výchozím nastavení po 8 najednou.

- **Vaše předplatná, libovolný dodavatel.** Tarify Claude, ChatGPT a Kimi, API klíče a lokální modely vedle sebe. Když jeden dosáhne limitu, úkol pokračuje na dalším enginu v pořadí, které určíte.
- **Agenti se ptají, rozhodujete vy.** Otázka přijde jako karta na telefon nebo do Telegramu. Hotová práce se použije, s Vrátit zpět jedním klepnutím.
- **Nic neopouští váš server.** Žádná analytika, žádné hlášení chyb, žádný cizí backend. Kód, soubory a tokeny leží v jednom adresáři, který zálohujete.

**Stav:** 0.0.x, autoři ji denně používají, počítejte s drobnými nedostatky. Žádná aplikace pro iPhone; sestavení nejsou podepsaná.

## Rychlý start

Potřebujete linuxový stroj s SSH (VPS nebo domácí server) a alespoň jedno z: předplatné Claude, ChatGPT nebo Kimi, API klíč, nebo lokální model.

1. **Nainstalujte aplikaci.** Stáhněte ji pro macOS, Windows nebo Linux ze stránky [Releases](https://github.com/coytx/gora/releases). Sestavení nejsou podepsaná: na macOS klikněte pravým tlačítkem a zvolte Otevřít (nebo `xattr -dr com.apple.quarantine /Applications/Gora.app`); ve Windows Další informace, Přesto spustit. Ke každému vydání je přiložen `SHA256SUMS`.
2. **Nainstalujte server.** V aplikaci se přes SSH připojte ke svému linuxovému stroji. Gora ho zkontroluje, případně nainstaluje Docker, stáhne `ghcr.io/coytx/gora-server`, spustí ho a spáruje, přičemž ukáže každý krok ([podrobnosti](deploy/installer/README.md)).
3. **Připojte engine a pošlete požadavek.** Přihlaste se u poskytovatele nebo přidejte klíč, otevřete projekt a napište, co chcete postavit.

<details>
<summary>Server ručně (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

Server naslouchá pouze na `127.0.0.1:4820`. Připojte se přes SSH tunel (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard nebo Tailscale, nebo reverzní proxy s TLS. Port 4820 nikdy nevystavujte přímo.
</details>

<details>
<summary>Sestavení desktopové aplikace ze zdrojů</summary>

Vyžaduje Node.js 22+ s npm, Python 3 (od Pythonu 3.12 se `setuptools`) a toolchain C/C++. Na macOS: Xcode Command Line Tools s přijatou licencí.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # volitelné: binárka Claude Code, jen pro režim agenta Claude
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, poté `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Přes HTTPS se nainstaluje jako aplikace ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** hotové APK přijde po redesignu mobilního klienta. Do té doby ho sestavte z [android/](android/README.md) (`npm ci`, `npm run build:apk`) a spárujte QR kódem zobrazeným v desktopové aplikaci.
- **Telegram:** vytvořte bota u @BotFather, vložte token v nastavení a spárujte jednorázovým kódem. Role a příkazy: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funkce

### Jeden požadavek, mnoho agentů najednou

Plánovač píše úkoly se závislostmi; nezávislé startují společně a úkoly, které sahají na stejné soubory, na sebe čekají. Každý úkol má vlastní větev gitu s worktree a vlastní engine: Claude Code, Codex, Kimi, jiného ACP agenta, endpoint kompatibilní s OpenAI nebo lokální model.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Odešle se požadavek, úkoly se objevují jeden po druhém, kliknutí otevře živé kroky úkolu Codex" width="100%">

### Otázky se dostanou na telefon

Agent, který potřebuje rozhodnutí, se zeptá a čeká. Otázka se na telefonu zobrazí jako karta s tlačítky odpovědi, takže práce nestojí, dokud nejste zpátky u stolu.

<img src="docs/assets/readme/gif-phone.gif" alt="Telefon ukazuje dva úkoly čekající na rozhodnutí; klepnutím na Odpovědět se otevře chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Čtyři obrazovky telefonu: seznam projektů, menu projektu, pracující agenti a návrhy webu pekárny" width="100%">

<sub>Přepracovaný klient pro Android: projekty, vše uvnitř projektu, pracující agenti a návrhy. Jeho zdrojový kód zatím není v <code>android/</code> a rozhraní je prozatím v ruštině.</sub>

### Mapa vašeho kódu, nakreslená z kódu

Gora prohledá projekt a nakreslí endpointy, služby a tabulky, kdo koho volá, se sekvenčními diagramy. Extraktory existují pro Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy a Zod. Agenti čtou stejnou mapu.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="Mapa kódu v aktuální verzi: aplikace, endpointy, tabulky, externí služba a volání mezi nimi" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="Mapa kódu, mřížka procesů a sekvenční diagram toku Orders" width="100%">

### Plán: nejdřív návrh obrazovek, potom kód

Vedle mapy je na kartě „Plán“ plátno pro návrh. Agenti na něm kreslí obrazovky projektu: verze pro počítač a telefon vedle sebe, seskupené do sekcí a složené z UI kitu samotného projektu. Barvy a písma jsou uložené ve značce projektu. Prvky můžete posouvat ručně, požádat AI o úpravu a obrazovku schválit dřív, než se z ní stane kód.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="Vlevo chat projektu s otázkou agenta, vpravo nakreslená stránka objednávky" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="Návrhové plátno: vrstvy, stránka objednávky a dokončení nákupu pro počítač i telefon, značka projektu s barvami a písmy" width="100%">

### Náhled a revize vedle chatu

Spusťte vývojový server vedle chatu, zkontrolujte ho ve velikostech telefon, tablet a notebook, vyberte prvek a požádejte agenta o změnu. Hotová práce se použije; diff je k dispozici, chcete-li ho číst, a Vrátit zpět vše vrátí.

<img src="docs/assets/readme/gif-preview.gif" alt="Panel náhledu ve velikostech Auto, Phone, Tablet a Laptop" width="100%">

### Automatizace

Spouštějte prompt podle plánu nebo při události, například při novém commitu na hlavní větvi.

<img src="docs/assets/readme/gif-automations.gif" alt="Dialog „Nová automatizace“; spouštěč se mění z plánu na událost" width="100%">

## Co dál v balení

- **Limity na jednom místě.** Lišta limitů ukazuje všechna vaše předplatná pohromadě; když je jedno plné, úkol přejde na další engine.
- **Designové plátno.** Agenti kreslí obrazovky ve stručném jazyce scén se sadou 29 komponent aplikace, 160 ikon a písmem Geist; lint rozvržení, snímky ve světlém a tmavém režimu a kritické kolo zkontrolují každou desku, než se zobrazí. Editor vypadá a funguje jako designový nástroj, i na telefonu. Import z Figmy přes plugin.
- **Telegram.** Mluvte s agenty a odpovídejte na jejich otázky tlačítky. S Telegram Business bot odpovídá zákazníkům a posílá vám karty leadů ([docs](docs/telegram-bot.md)).
- **Agent na vašem Macu (jen macOS).** Soubory, terminál, aplikace a obrazovka, každé jako zvláštní oprávnění, které udělujete, každá akce zaznamenána, Stop kdykoli.
- **Pluginy a MCP na jedné stránce.** Balíčky skillů a MCP serverů se skutečným stavem serverů; každá instalace řekne, co se stalo. Přidejte vlastní servery, skilly a slash příkazy.
- **Přihlášení přes GitHub.** Propojte účet v nastavení (kód zařízení, žádný token k vložení) a vytvořte projekt rovnou z jednoho ze svých repozitářů.
- **Soukromé projekty.** Skryjte projekt za 4–6místný PIN.
- **Vlastní výstupní IP.** Veďte odchozí provoz serveru přes vlastní VDS; Gora to nastaví přes SSH a stav ukáže ve stavovém řádku.
- **Úklid.** Noční úklid odstraní dokončené worktrees úkolů, zastavené kontejnery a zastaralé artefakty.
- **Pracovní prostor.** Kalendář, finance, lidé, poznámky, tabule, paměť sdílená agenty, šifrovaný trezor a souborový disk.
- **A dále:** režim plánu a podagenti, integrovaný terminál a prohlížeč souborů, hlasové diktování, nástroj příkazové řádky `gora` pro agenty na serveru, Studio pro obrázky, video a zvuk.
- **12 jazyků rozhraní.** Ruština, angličtina, němčina, francouzština, španělština, italština, portugalština, polština, nizozemština, ukrajinština, čeština, švédština. Webový klient se instaluje jako aplikace; Android se páruje QR kódem.

| Engine | Připojení přes |
|---|---|
| Claude Code | předplatné nebo API klíč |
| Codex | předplatné ChatGPT nebo API klíč |
| Kimi | předplatné nebo API klíč |
| Cursor, OpenCode, Qwen | jejich vlastní CLI |
| Libovolný endpoint kompatibilní s OpenAI, lokální modely | vaše URL a klíč |
| Vlastní ACP agenti | příkaz, který nastavíte |

## Jak to funguje

`požadavek → plán (≤ 50 úkolů, závislosti) → agenti paralelně (každý na vlastní větvi) → otázky pro vás → použít → Vrátit zpět`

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

Server plánuje, spouští agenty, udržuje jejich běhy, zatímco notebook spí, a vše ukládá do jednoho adresáře profilu (databáze SQLite, soubory, trezor, logy běhů), který zálohujete jako každou databázi. Předplatná fungují přes oficiální nástroj každého poskytovatele a vaše vlastní přihlášení; přihlašovací údaje zůstávají na vašem serveru.

## Je Gora pro vás?

**Ano, pokud** platíte za více než jedno AI předplatné, chcete, aby agenti pracovali se zavřeným notebookem, a chcete mít kód a tokeny na vlastním stroji.

**Zatím ne, pokud chcete:**

- editor s AI doplňováním (Gora ho nemá; používejte ji vedle svého IDE);
- agenty v cizím cloudu bez vlastního hostingu (potřebujete server);
- aplikaci pro iPhone (existuje jen webový klient);
- podepsané instalátory (jsou v plánu).

Gora komunikuje jen se službami, které nastavíte: poskytovatelé agentů a endpointy modelů s vašimi klíči, váš server a případně veřejné CDN, pokud je zapnete. AI se vašeho počítače dotýká jen přes nástroje, které povolíte.

## FAQ

### Co se stane, když dva agenti sáhnou na stejný soubor?

Gora se snaží zabránit tomu, aby to dělali současně. Když hlavní agent vytvoří úkol, uvede cesty, které smí úkol měnit (`scopePaths`). Pokud se nový zapisující úkol překrývá s aktivním (stejný soubor nebo cesta uvnitř cizí složky), Gora ho automaticky zařadí za dřívější a ten se sám spustí, jakmile předchozí skončí. Plánovací úkoly jen pro čtení se nikdy nezdržují a úkol čekající na vaši odpověď nikoho neblokuje.

Omezení: funguje to na cestách, které hlavní agent uvedl, na úrovni souborů a složek, ne řádků. Gora nesleduje, co agent skutečně upravuje, takže neuvedená úprava se tady nezachytí. Není to ani globální plánovač: nový úkol se porovnává jen s úkoly, které už jsou aktivní ve stejném projektovém chatu. Pokud se kvůli příliš širokým cestám plán stane téměř sekvenčním, Gora to hlavnímu agentovi oznámí a ten má cesty zúžit nebo sdílené soubory přesunout do jednoho úkolu.

### A když se stejný soubor přesto změní na dvou místech?

Konflikt se projeví při začleňování hotové práce do hlavní větve. Gora začleňuje v rámci projektu po jednom úkolu, v pořadí dokončení. Pokud merge skončí konfliktem, je zrušen (hlavní větev zůstane nedotčená) a agent daného úkolu je jednou požádán, aby do své kopie sloučil aktuální hlavní větev, vyřešil každý překryv se zachováním záměru obou stran, znovu spustil kontroly a znovu ohlásil dokončení. Poté Gora práci začlení znovu sama. Člověk není potřeba; pokud to agent nezvládne, karta ukáže konfliktní soubory a hlavní chat dostane upozornění.

### Kdo práci zkontroluje, než skončí na main? Testuje se společný výsledek?

Každý agent úkolu spouští své vlastní kontroly ve svém worktree, než ohlásí hotovo (typecheck, testy, cokoli projekt definuje v `.gora/checks.yaml`). Kontroly procházejí registrem, který vytváří otisk vstupů: úspěšná kontrola se neopakuje, dokud se její vstupy nezmění, a selhání se nikdy neukládá do mezipaměti.

Testování společného výsledku více úkolů před automatickým mergem (fronta mergů, která spouští vaše testy nad součtem změn a zachytí nekompatibilní API) přijde v jedné z nejbližších aktualizací. Zatím se může merge čistý textově, ale nekompatibilní významově, dostat na main. Co je k dispozici místo toho: hlavní agent má po pomocnících sám spustit kontroly a opravit integraci; úkoly s `dependsOn` začínají s už začleněnou hotovou prací předchůdců; každé automatické začlenění je samostatný commit s tlačítkem „Vrátit zpět“. Projekt lze také přepnout do ručního režimu, kde každý výsledek sami prohlížíte a přijímáte.

### A co migrace a sdílené soubory, které „nikomu nepatří“?

Samostatný zámek na migrace neexistuje. Platí stejné mechanismy: uveďte složku s migracemi v rozsahu úkolu, který ji vlastní, a úkoly, které ji uvedou také, se zařadí do fronty za něj. Pokud vaše vlastní změna rozbije test nebo fixture mimo váš rozsah (například kontrolu „poslední migrace“), má agent opravu provést nejmenší možnou úpravou a uvést ji v hlášení, místo aby se zastavil a ptal. Otázky na peníze, mazání, publikaci, přístupové údaje a cokoli nevratného stále jdou k vám.

### Musím dělat rebase ručně?

Ne. Hotová práce se do hlavní větve začleňuje automaticky (merge, ne rebase), jako samostatný commit, který „Vrátit zpět“ přesně odvolá. Pokud má vaše hlavní složka neuložené úpravy, Gora provede merge vedle nich a nikdy se nedotkne souborů, které právě upravujete; pokud práce mění právě tyto soubory, počká, až uložíte. Jen projekty v ručním režimu vyžadují, abyste klikli na přijmout.

### Sdílejí worktree porty a databáze?

Soubory ne: každý úkol má vlastní git worktree. Běhové prostředí je zatím sdílené: agenti na serveru používají rootless Docker daemon a publikují testovací porty z jednoho rozsahu (ve výchozím stavu 20000–20999). Vlastní blok portů a jednorázová databáze pro každý úkol přijdou v budoucích aktualizacích. Agenti mají pojmenovávat compose projekty, nastavovat limity paměti, nepoužívat pevné porty a po skončení kontejnery vypnout. Těžké úlohy procházejí sdílenou frontou, aby nevyčerpaly paměť, kontejnery mohou nést štítek `gora.task` a po skončení úkolu se odstraní, a úklidový proces zastavuje kontejnery starší než 24 hodin.

### Jak obecně zabránit tomu, aby si worktree překážely?

Samostatný worktree a větev pro každý úkol, oddělené rozsahy, automatické řazení při překryvu, pomocníci, kteří v cizí složce nespouštějí git ani neinstalují balíčky, jedno začlenění najednou na projekt a limity zdrojů pro procesy agentů. Zbytek je práce hlavního agenta při rozdělování úkolů.

### Je pravda, že „fronta je těžší než paralelismus“? Strávím půl dne řešením konfliktů?

Fronta je skutečně ta těžká část a Gora pokrývá běžný případ: překryv uvedených rozsahů se změní na pořadí. Jak dobře to funguje, závisí na rozdělení práce, proto má hlavní agent upřednostňovat mnoho malých úkolů s oddělenými cestami, `dependsOn` používat jen tehdy, když úkol opravdu čte výsledek předchůdce (závislý úkol čeká na celý řetězec), a nejdřív udělat společný úkol s kontraktem. V praxi se konflikty vracejí agentovi, který je způsobil, ne vám.

### Kde agenti běží? Musím server hlídat?

Na vašem vlastním serveru (Linux, Docker). Instalátor nastaví server Gora a volitelný skript hostitele připraví rootless Docker daemon pro agenty, se stropy paměti a CPU a zmíněným úklidovým procesem. Před aktualizací serveru Gora přejde do režimu drain: běžící úkoly uloží práci do WIP commitu a pozastaví se, nic nového nezačne a po restartu úkoly pokračují samy. Mobilní aplikace i desktop se znovu připojí ke stejnému serveru.

### Jsou instalátory podepsané? Je vlastní hostování bezpečné?

Částečně. Samotné aktualizace se ověřují: každé vydání má manifest podepsaný Ed25519, aplikace ověří podpis vestavěným klíčem a poté sha256 a velikost stažení, než cokoli nainstaluje. Instalátory ale zatím nejsou podepsané certifikáty Apple ani Windows. Buildy pro macOS z CI jsou podepsané ad hoc (bez Apple Developer ID), takže Gatekeeper vás při prvním spuštění požádá o potvrzení. Buildy pro Windows nejsou podepsané a SmartScreen upozorní; automatické aktualizace ve Windows jsou ve výchozím stavu vypnuté a nebyly testovány na skutečném Windows. Server běží jako kontejner: připněte image podle digestu v instalátoru a při ručním stahování vydání zkontrolujte jeho `SHA256SUMS`. Podepisování instalátorů certifikáty Apple a Windows a podepisování image serveru přijde v budoucích aktualizacích.

### Mýty

**„Půl dne zmizí v konfliktech.“** Konflikty řeší automaticky agent, kterému úkol patří, a to až poté, co Gora už seřadila úkoly s překrývajícími se uvedenými rozsahy. Logické konflikty, které textový merge nevidí, pokryje fronta mergů testující společný výsledek, plánovaná v nejbližších aktualizacích; do té doby je odpovědí „Vrátit zpět“ a lepší rozdělení, ne ruční rebase.

**„Multiagentnost je prázdné povídání, když nelze upravovat jeden soubor současně.“** Gora se ani nesnaží nechat dva agenty psát do jednoho souboru najednou. Řadí je do fronty, což je levnější a bezpečnější než slučování dvou živých úprav: paralelně běží práce na nezávislých souborech a sdílené soubory jdou jeden po druhém.

## Plán vývoje

| Kdy | Co |
|---|---|
| Dále | Hotové APK pro Android v Releases, po redesignu mobilního klienta |
| Dále | Podepsaná a notarizovaná sestavení pro macOS; podepsaný instalátor pro Windows |
| Dále | Obraz serveru zveřejněný u každého release tagu |
| Dále | Fronta mergů, která před automatickým mergem otestuje společné změny |
| Dále | Vlastní blok portů a jednorázová databáze pro každý úkol |
| Dále | Podepsaný image serveru |

Podrobnosti v [ROADMAP.md](ROADMAP.md).

## Přispívání

Pull requesty jsou vítány. Přečtěte si [CONTRIBUTING.md](CONTRIBUTING.md); externí příspěvky vyžadují podpis [CLA](CLA.md). Dodržujte [Kodex chování](CODE_OF_CONDUCT.md). Chyby a nápady: [otevřete issue](https://github.com/coytx/gora/issues). Bezpečnostní problémy: [SECURITY.md](SECURITY.md). Programovací agenti: [AGENTS.md](AGENTS.md).

## Licence

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): zdarma k použití, studiu, úpravám a sdílení. Pokud Goru distribuujete nebo necháte jiné používat upravenou verzi přes síť, nabídněte jim zdrojový kód pod AGPL.
- **Komerční licence** ([COMMERCIAL.md](COMMERCIAL.md)): pro proprietární úpravy, vložení do uzavřeného produktu nebo nabízení Gory jako služby bez sdílení zdrojového kódu. Kontakt: [partners@dopnex.com](mailto:partners@dopnex.com).

Části Gory vycházejí z projektu 1Code od 21st.dev pod licencí Apache-2.0; upozornění jsou v [NOTICE](NOTICE). Komponenty třetích stran si ponechávají vlastní licence. Názvy a značky Gora a značka hada patří Coytx & Dopnex. Gora není spojena s Anthropic, OpenAI, Moonshot AI, Cursor ani jinou firmou, jejíž produkt může připojit; všechny názvy patří jejich majitelům.

---

<p align="center"><sub>Vyrobeno v Arménii a Rusku &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
