<h1 align="center"><img src="docs/assets/golem-hero.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Własny orkiestrator agentów programistycznych AI.</b><br>
Jedna prośba staje się planem. Claude Code, Codex, Kimi i modele lokalne wykonują go równolegle na Twoim serwerze. Odpowiadasz na ich pytania z telefonu i cofasz wszystko, co Ci się nie podoba.</p>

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
  <b>Polski</b> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>Wersja angielska jest wiodąca; tłumaczenia mogą być opóźnione.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Wpisywana jest prośba, pojawia się pięć zadań, otwiera się pytanie agenta, pokazana jest karta wyniku" width="100%">
</p>

Gora to aplikacja open source na komputer, do przeglądarki i na Androida, oparta na jednym serwerze, który uruchamiasz sam. Opisujesz cel w czacie; planista dzieli go na maksymalnie 50 zadań z zależnościami; każde zadanie działa jako osobny agent na własnej gałęzi git, domyślnie po 8 naraz.

- **Twoje subskrypcje, dowolny dostawca.** Plany Claude, ChatGPT i Kimi, klucze API i modele lokalne obok siebie. Gdy jeden osiągnie limit, zadanie jest kontynuowane na kolejnym silniku w ustalonej przez Ciebie kolejności.
- **Agenci pytają, Ty decydujesz.** Pytanie trafia jako karta na telefon lub do Telegrama. Zakończona praca jest stosowana, z Cofnij jednym kliknięciem.
- **Nic nie opuszcza Twojego serwera.** Bez analityki, bez raportów o błędach, bez cudzego backendu. Kod, pliki i tokeny leżą w jednym katalogu, z którego robisz kopie zapasowe.

**Stan:** 0.0.x, na co dzień używany przez autorów, spodziewaj się niedociągnięć. Brak aplikacji na iPhone'a; wersje nie są podpisane.

## Szybki start

Potrzebujesz maszyny z Linuksem i SSH (VPS lub domowy serwer) oraz co najmniej jednego z: subskrypcji Claude, ChatGPT lub Kimi, klucza API albo modelu lokalnego.

1. **Zainstaluj aplikację.** Pobierz ją na macOS, Windows lub Linuksa z [Releases](https://github.com/coytx/gora/releases). Wersje nie są podpisane: na macOS kliknij prawym przyciskiem i wybierz Otwórz (albo `xattr -dr com.apple.quarantine /Applications/Gora.app`); w Windows Więcej informacji, Uruchom mimo to. Do każdego wydania dołączony jest `SHA256SUMS`.
2. **Zainstaluj serwer.** W aplikacji połącz się przez SSH ze swoją maszyną z Linuksem. Gora ją sprawdzi, w razie potrzeby zainstaluje Dockera, pobierze `ghcr.io/coytx/gora-server`, uruchomi i sparuje, pokazując każdy krok ([szczegóły](deploy/installer/README.md)).
3. **Podłącz silnik i wyślij prośbę.** Zaloguj się u dostawcy lub dodaj klucz, otwórz projekt i napisz, co chcesz zbudować.

<details>
<summary>Serwer ręcznie (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.115 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

Serwer nasłuchuje wyłącznie na `127.0.0.1:4820`. Łącz się przez tunel SSH (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard lub Tailscale albo reverse proxy z TLS. Nigdy nie wystawiaj portu 4820 bezpośrednio.
</details>

<details>
<summary>Budowanie aplikacji desktopowej ze źródeł</summary>

Wymaga Node.js 22+ z npm, Pythona 3 (z `setuptools` od Pythona 3.12) i zestawu narzędzi C/C++. Na macOS: Xcode Command Line Tools z zaakceptowaną licencją.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # opcjonalnie: binarka Claude Code, tylko dla trybu agenta Claude
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, następnie `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Przez HTTPS instaluje się jak aplikacja ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** gotowy APK jest planowany na **2026-12-12**. Do tego czasu zbuduj go z [android/](android/README.md) (`npm ci`, `npm run build:apk`) i sparuj kodem QR pokazanym w aplikacji desktopowej.
- **Telegram:** utwórz bota u @BotFather, wklej token w ustawieniach i sparuj jednorazowym kodem. Role i polecenia: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funkcje

### Jedna prośba, wielu agentów naraz

Planista pisze zadania z zależnościami; niezależne startują razem, a zadania dotykające tych samych plików czekają na siebie. Każde zadanie dostaje własną gałąź git z worktree i własny silnik: Claude Code, Codex, Kimi, innego agenta ACP, endpoint zgodny z OpenAI lub model lokalny.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Prośba zostaje wysłana, zadania pojawiają się jedno po drugim, kliknięcie otwiera kroki na żywo zadania Codex" width="100%">

### Pytania trafiają na telefon

Agent, który potrzebuje decyzji, pyta i czeka. Pytanie pojawia się na telefonie jako karta z przyciskami odpowiedzi, więc praca nie stoi, dopóki nie wrócisz do biurka.

<img src="docs/assets/readme/gif-phone.gif" alt="Telefon pokazuje dwa zadania czekające na decyzję; dotknięcie Odpowiedz otwiera czat" width="100%">

### Mapa Twojego kodu, narysowana z kodu

Gora skanuje projekt i rysuje endpointy, usługi i tabele, kto kogo wywołuje, z diagramami sekwencji. Istnieją ekstraktory dla Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy i Zod. Agenci czytają tę samą mapę.

<img src="docs/assets/readme/gif-structure.gif" alt="Mapa kodu, siatka procesów i diagram sekwencji przepływu Orders" width="100%">

### Podgląd i przegląd obok czatu

Uruchom serwer deweloperski obok czatu, sprawdź go w rozmiarach telefonu, tabletu i laptopa, wybierz element i poproś agenta o zmianę. Zakończona praca jest stosowana; diff jest do wglądu, a Cofnij przywraca poprzedni stan.

<img src="docs/assets/readme/gif-preview.gif" alt="Panel podglądu w rozmiarach Auto, Phone, Tablet i Laptop" width="100%">

### Automatyzacje

Uruchamiaj prompt według harmonogramu lub po zdarzeniu, na przykład po nowym commicie na głównej gałęzi.

<img src="docs/assets/readme/gif-automations.gif" alt="Okno „Nowa automatyzacja”; wyzwalacz zmienia się z harmonogramu na zdarzenie" width="100%">

## Co jeszcze w pakiecie

- **Limity w jednym miejscu.** Pasek limitów pokazuje wszystkie Twoje subskrypcje razem; gdy jedna się wyczerpie, zadanie przechodzi na kolejny silnik.
- **Kanwa projektowa.** Agenci rysują ekrany, importują z Figmy przez wtyczkę i porównują je z profilem marki.
- **Telegram.** Rozmawiaj z agentami i odpowiadaj na ich pytania przyciskami. Z Telegram Business bot odpowiada klientom i wysyła Ci karty leadów ([docs](docs/telegram-bot.md)).
- **Agent na Twoim Macu (tylko macOS).** Pliki, terminal, aplikacje i ekran, każde jako osobne uprawnienie, które nadajesz, każda akcja zapisana w dzienniku, Stop w dowolnej chwili.
- **Wtyczki i MCP.** Pakiety skilli i serwerów MCP; dodawaj własne serwery, skille i polecenia slash.
- **Przestrzeń robocza.** Kalendarz, finanse, ludzie, notatki, tablice, pamięć współdzielona przez agentów, szyfrowany sejf i dysk plików.
- **Oraz:** tryb planowania i subagenci, wbudowany terminal i przeglądarka plików, dyktowanie głosowe, narzędzie wiersza poleceń `gora` dla agentów na serwerze, Studio do obrazów, wideo i dźwięku.
- **12 języków interfejsu.** Rosyjski, angielski, niemiecki, francuski, hiszpański, włoski, portugalski, polski, niderlandzki, ukraiński, czeski, szwedzki. Klient webowy instaluje się jak aplikacja; Android paruje się kodem QR.

| Silnik | Połączenie przez |
|---|---|
| Claude Code | subskrypcja lub klucz API |
| Codex | subskrypcja ChatGPT lub klucz API |
| Kimi | subskrypcja lub klucz API |
| Cursor, OpenCode, Qwen | własne CLI |
| Dowolny endpoint zgodny z OpenAI, modele lokalne | Twój URL i klucz |
| Własni agenci ACP | polecenie, które konfigurujesz |

## Jak to działa

`prośba → plan (≤ 50 zadań, zależności) → agenci równolegle (każdy na własnej gałęzi) → pytania do Ciebie → zastosuj → Cofnij`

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

Serwer planuje, uruchamia agentów, podtrzymuje ich przebiegi, gdy laptop śpi, i przechowuje wszystko w jednym katalogu profilu (baza SQLite, pliki, sejf, dzienniki uruchomień), z którego robisz kopie jak z każdej bazy. Subskrypcje działają przez oficjalne narzędzie każdego dostawcy i Twoje własne logowanie; poświadczenia zostają na Twoim serwerze.

## Czy Gora jest dla Ciebie?

**Tak, jeśli** płacisz za więcej niż jedną subskrypcję AI, chcesz, by agenci pracowali przy zamkniętym laptopie, i chcesz mieć kod oraz tokeny na własnej maszynie.

**Jeszcze nie, jeśli chcesz:**

- edytor z autouzupełnianiem AI (Gora go nie ma; używaj jej obok swojego IDE);
- agentów w cudzej chmurze bez własnego hostingu (potrzebujesz serwera);
- aplikację na iPhone'a (jest tylko klient webowy);
- podpisane instalatory (w planach).

Gora komunikuje się tylko z usługami, które skonfigurujesz: dostawcami agentów i endpointami modeli z Twoimi kluczami, Twoim serwerem oraz opcjonalnymi publicznymi CDN, jeśli je włączysz. AI dotyka Twojego komputera tylko przez narzędzia, które udostępnisz.

## Plan rozwoju

| Kiedy | Co |
|---|---|
| Do 2026-12-12 | Gotowy APK na Androida w Releases |
| Dalej | Podpisane i notaryzowane wersje na macOS; podpisany instalator Windows |
| Dalej | Obraz serwera publikowany przy każdym tagu wydania |

Szczegóły w [ROADMAP.md](ROADMAP.md).

## Współtworzenie

Pull requesty są mile widziane. Przeczytaj [CONTRIBUTING.md](CONTRIBUTING.md); wkład z zewnątrz wymaga podpisania [CLA](CLA.md). Przestrzegaj [Kodeksu postępowania](CODE_OF_CONDUCT.md). Błędy i pomysły: [otwórz issue](https://github.com/coytx/gora/issues). Problemy z bezpieczeństwem: [SECURITY.md](SECURITY.md). Agenci programistyczni: [AGENTS.md](AGENTS.md).

## Licencja

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): można swobodnie używać, badać, modyfikować i udostępniać. Jeśli rozpowszechniasz Gorę lub pozwalasz innym korzystać ze zmodyfikowanej wersji przez sieć, udostępnij im swój kod źródłowy na licencji AGPL.
- **Licencja komercyjna** ([COMMERCIAL.md](COMMERCIAL.md)): dla zastrzeżonych modyfikacji, osadzenia w zamkniętym produkcie lub oferowania Gory jako usługi bez udostępniania kodu. Kontakt: [partners@dopnex.com](mailto:partners@dopnex.com).

Części Gory pochodzą z projektu 1Code (21st.dev) na licencji Apache-2.0; informacje w [NOTICE](NOTICE). Komponenty zewnętrzne zachowują własne licencje. Nazwy i znaki Gora oraz golem należą do Coytx & Dopnex. Gora nie jest powiązana z Anthropic, OpenAI, Moonshot AI, Cursor ani żadną inną firmą, której produkty może łączyć; wszystkie nazwy należą do ich właścicieli.

---

<p align="center"><sub>Stworzone w Armenii i Rosji &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
