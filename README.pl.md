<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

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
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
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
- **Android:** gotowy APK pojawi się po redesignie klienta mobilnego. Do tego czasu zbuduj go z [android/](android/README.md) (`npm ci`, `npm run build:apk`) i sparuj kodem QR pokazanym w aplikacji desktopowej.
- **Telegram:** utwórz bota u @BotFather, wklej token w ustawieniach i sparuj jednorazowym kodem. Role i polecenia: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Funkcje

### Jedna prośba, wielu agentów naraz

Planista pisze zadania z zależnościami; niezależne startują razem, a zadania dotykające tych samych plików czekają na siebie. Każde zadanie dostaje własną gałąź git z worktree i własny silnik: Claude Code, Codex, Kimi, innego agenta ACP, endpoint zgodny z OpenAI lub model lokalny.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Prośba zostaje wysłana, zadania pojawiają się jedno po drugim, kliknięcie otwiera kroki na żywo zadania Codex" width="100%">

### Pytania trafiają na telefon

Agent, który potrzebuje decyzji, pyta i czeka. Pytanie pojawia się na telefonie jako karta z przyciskami odpowiedzi, więc praca nie stoi, dopóki nie wrócisz do biurka.

<img src="docs/assets/readme/gif-phone.gif" alt="Telefon pokazuje dwa zadania czekające na decyzję; dotknięcie Odpowiedz otwiera czat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Cztery ekrany telefonu: lista projektów, menu projektu, pracujący agenci i makiety strony piekarni" width="100%">

<sub>Przeprojektowany klient Android: projekty, zawartość projektu, pracujący agenci i makiety. Jego kodu źródłowego nie ma jeszcze w <code>android/</code>, a interfejs jest na razie po rosyjsku.</sub>

### Mapa Twojego kodu, narysowana z kodu

Gora skanuje projekt i rysuje endpointy, usługi i tabele, kto kogo wywołuje, z diagramami sekwencji. Istnieją ekstraktory dla Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy i Zod. Agenci czytają tę samą mapę.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="Mapa kodu w bieżącej wersji: aplikacja, endpointy, tabele, usługa zewnętrzna i wywołania między nimi" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="Mapa kodu, siatka procesów i diagram sekwencji przepływu Orders" width="100%">

### Schemat: najpierw projekt ekranów, potem kod

Obok mapy karta „Schemat” zawiera płótno do projektowania. Agenci rysują na nim ekrany projektu: wersje na komputer i telefon obok siebie, pogrupowane w sekcje i złożone z zestawu UI samego projektu. Kolory i kroje pisma są zapisane w marce projektu. Możesz przesuwać elementy ręcznie, poprosić AI o zmianę i zatwierdzić ekran, zanim stanie się kodem.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="Po lewej czat projektu z pytaniem agenta, po prawej narysowana strona zamówienia" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="Płótno projektowe: warstwy, strona zamówienia i finalizacja w wersjach na komputer i telefon, marka projektu z kolorami i krojami pisma" width="100%">

### Podgląd i przegląd obok czatu

Uruchom serwer deweloperski obok czatu, sprawdź go w rozmiarach telefonu, tabletu i laptopa, wybierz element i poproś agenta o zmianę. Zakończona praca jest stosowana; diff jest do wglądu, a Cofnij przywraca poprzedni stan.

<img src="docs/assets/readme/gif-preview.gif" alt="Panel podglądu w rozmiarach Auto, Phone, Tablet i Laptop" width="100%">

### Automatyzacje

Uruchamiaj prompt według harmonogramu lub po zdarzeniu, na przykład po nowym commicie na głównej gałęzi.

<img src="docs/assets/readme/gif-automations.gif" alt="Okno „Nowa automatyzacja”; wyzwalacz zmienia się z harmonogramu na zdarzenie" width="100%">

## Co jeszcze w pakiecie

- **Limity w jednym miejscu.** Pasek limitów pokazuje wszystkie Twoje subskrypcje razem; gdy jedna się wyczerpie, zadanie przechodzi na kolejny silnik.
- **Kanwa projektowa.** Agenci rysują ekrany w zwartym języku scen, z zestawem 29 komponentów aplikacji, 160 ikon i fontem Geist; lint układu, zrzuty w jasnym i ciemnym motywie oraz przebieg krytyka sprawdzają każdą planszę, zanim zostanie pokazana. Edytor wygląda i działa jak narzędzie do projektowania, także na telefonie. Import z Figma przez wtyczkę.
- **Telegram.** Rozmawiaj z agentami i odpowiadaj na ich pytania przyciskami. Z Telegram Business bot odpowiada klientom i wysyła Ci karty leadów ([docs](docs/telegram-bot.md)).
- **Agent na Twoim Macu (tylko macOS).** Pliki, terminal, aplikacje i ekran, każde jako osobne uprawnienie, które nadajesz, każda akcja zapisana w dzienniku, Stop w dowolnej chwili.
- **Wtyczki i MCP na jednej stronie.** Pakiety skilli i serwerów MCP z prawdziwym statusem serwerów; każda instalacja mówi, co się stało. Dodawaj własne serwery, skille i polecenia slash.
- **Logowanie przez GitHub.** Połącz konto w ustawieniach (kod urządzenia, bez wklejania tokena) i utwórz projekt prosto z jednego ze swoich repozytoriów.
- **Prywatne projekty.** Ukryj projekt za 4–6-cyfrowym PIN-em.
- **Własny wyjściowy IP.** Kieruj ruch wychodzący serwera przez własny VDS; Gora konfiguruje to przez SSH i pokazuje status na pasku stanu.
- **Porządki.** Nocne czyszczenie usuwa zakończone worktree zadań, zatrzymane kontenery i nieaktualne artefakty.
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

## FAQ

### Co się stanie, gdy dwóch agentów dotknie tego samego pliku?

Gora stara się nie dopuścić do tego, by robili to jednocześnie. Gdy główny agent tworzy zadanie, wskazuje ścieżki, które zadanie może zmieniać (`scopePaths`). Jeśli nowe zadanie piszące nakłada się na aktywne (ten sam plik albo ścieżka wewnątrz cudzego katalogu), Gora automatycznie ustawia je po wcześniejszym i rusza ono samo, gdy tamto się skończy. Zadania planistyczne tylko do odczytu nigdy nie są wstrzymywane, a zadanie czekające na Twoją odpowiedź nikogo nie blokuje.

Ograniczenia: działa to na ścieżkach zadeklarowanych przez głównego agenta, na poziomie plików i katalogów, nie linii. Gora nie śledzi, co agent faktycznie edytuje, więc niezadeklarowana zmiana nie zostanie tu wykryta. To też nie jest globalny harmonogram: nowe zadanie porównuje się z już aktywnymi zadaniami tego samego czatu projektu. Jeśli przez zbyt szerokie ścieżki plan staje się niemal sekwencyjny, Gora informuje o tym głównego agenta, który ma zawęzić ścieżki albo zebrać wspólne pliki w jednym zadaniu.

### A jeśli ten sam plik i tak zmieni się w dwóch miejscach?

Konflikt wychodzi przy włączaniu gotowej pracy do głównej gałęzi. Gora włącza po jednym zadaniu naraz na projekt, w kolejności ukończenia. Jeśli merge kończy się konfliktem, jest przerywany (główna gałąź zostaje nietknięta), a agenta zadania prosi się raz o zmergowanie bieżącej głównej gałęzi do swojej kopii, rozwiązanie każdego nakładania się z zachowaniem intencji obu stron, ponowne uruchomienie kontroli i ponowne zgłoszenie ukończenia. Potem Gora sama włącza pracę jeszcze raz. Człowiek nie jest potrzebny; jeśli agent sobie nie poradzi, karta pokazuje konfliktujące pliki, a główny czat dostaje powiadomienie.

### Kto sprawdza pracę, zanim trafi do main? Czy łączny wynik jest testowany?

Każdy agent zadania uruchamia własne kontrole w swoim worktree, zanim zgłosi ukończenie (typecheck, testy, cokolwiek projekt zdefiniował w `.gora/checks.yaml`). Kontrole przechodzą przez rejestr, który tworzy odcisk wejść: zaliczona kontrola nie jest powtarzana, dopóki jej wejścia się nie zmienią, a porażka nigdy nie trafia do pamięci podręcznej.

Testowanie łącznego wyniku wielu zadań przed automatycznym mergem (kolejka merge, która uruchamia Twoje testy na sumie zmian i wyłapuje niezgodne API) pojawi się w jednej z najbliższych aktualizacji. Na razie merge czysty tekstowo, ale niezgodny znaczeniowo, może trafić do main. Co jest w zamian: główny agent ma po pomocnikach sam uruchomić kontrole i naprawić integrację; zadania z `dependsOn` startują z już włączoną gotową pracą poprzedników; każde automatyczne włączenie to osobny commit z przyciskiem „Cofnij”. Projekt można też przełączyć na tryb ręczny, w którym sam przeglądasz i akceptujesz każdy wynik.

### A migracje i wspólne pliki, które „są niczyje”?

Osobnej blokady migracji nie ma. Działają te same mechanizmy: zadeklaruj katalog migracji w zakresie zadania, które nim zarządza, a zadania, które też go deklarują, ustawią się za nim w kolejce. Jeśli Twoja własna zmiana psuje test lub fixture poza Twoim zakresem (np. asercję „ostatniej migracji”), agent ma to naprawić najmniejszą możliwą zmianą i wymienić w raporcie, zamiast zatrzymywać się z pytaniem. Pytania o pieniądze, usuwanie, publikację, dane dostępowe i wszystko nieodwracalne nadal trafiają do Ciebie.

### Czy trzeba robić rebase ręcznie?

Nie. Gotowa praca jest automatycznie włączana do głównej gałęzi (merge, nie rebase), jako osobny commit, który „Cofnij” wycofuje dokładnie. Jeśli w głównym katalogu masz niezapisane zmiany, Gora robi merge obok nich i nigdy nie dotyka plików, które edytujesz; jeśli praca zmienia właśnie te pliki, czeka, aż zapiszesz. Tylko projekty w trybie ręcznym wymagają kliknięcia „przyjmij”.

### Czy worktree współdzielą porty i bazy danych?

Pliki nie: każde zadanie ma własny worktree gita. Środowisko uruchomieniowe na razie jest wspólne: agenci na serwerze używają demona Docker w trybie rootless i publikują porty testowe z jednego zakresu (domyślnie 20000-20999). Własny blok portów i jednorazowa baza danych na zadanie pojawią się w przyszłych aktualizacjach. Agenci mają nazywać projekty compose, ustawiać limity pamięci, nie zajmować stałych portów i wyłączać kontenery po zakończeniu. Ciężkie zadania idą przez wspólną kolejkę, by nie zjadły pamięci, kontenery mogą nosić etykietę `gora.task` i są usuwane po zakończeniu zadania, a sprzątacz zatrzymuje kontenery starsze niż 24 godziny.

### Jak w ogóle nie dopuścić, by worktree sobie przeszkadzały?

Osobny worktree i gałąź na zadanie, rozłączne zakresy, automatyczna kolejność przy nakładaniu się, pomocnicy, którzy nie uruchamiają gita ani nie instalują pakietów w cudzym katalogu, jedno włączenie naraz na projekt i limity zasobów dla procesów agentów. Reszta należy do głównego agenta przy dzieleniu pracy.

### Czy to prawda, że „kolejkowanie jest trudniejsze niż równoległość”? Czy pół dnia pójdzie na konflikty?

Kolejkowanie rzeczywiście jest trudną częścią, a Gora obsługuje typowy przypadek: nakładanie się zadeklarowanych zakresów staje się kolejnością. Jak dobrze to działa, zależy od podziału pracy, dlatego główny agent ma preferować wiele małych zadań o rozłącznych ścieżkach, używać `dependsOn` tylko gdy zadanie naprawdę czyta wynik poprzednika (zadanie zależne czeka na cały łańcuch) i najpierw wykonać wspólne zadanie kontraktowe. W praktyce konflikty wracają do agenta, który je spowodował, a nie do Ciebie.

### Gdzie działają agenci? Czy muszę niańczyć serwer?

Na Twoim własnym serwerze (Linux, Docker). Instalator stawia serwer Gora, a opcjonalny skrypt hosta przygotowuje demona Docker w trybie rootless dla agentów, z limitami pamięci i CPU oraz wspomnianym sprzątaczem. Przed aktualizacją serwera Gora przechodzi w tryb drain: działające zadania zapisują pracę w commicie WIP i się wstrzymują, nic nowego nie startuje, a po restarcie zadania wznawiają się same. Aplikacja na telefonie i desktop łączą się ponownie z tym samym serwerem.

### Czy instalatory są podpisane? Czy self-hosting jest bezpieczny?

Częściowo. Same aktualizacje są weryfikowane: każde wydanie ma manifest podpisany Ed25519, aplikacja sprawdza podpis wbudowanym kluczem, a potem sha256 i rozmiar pobrania, zanim cokolwiek zainstaluje. Instalatory nie są jeszcze podpisane certyfikatami Apple ani Windows. Buildy macOS z CI są podpisane ad hoc (bez Apple Developer ID), więc Gatekeeper poprosi o potwierdzenie pierwszego uruchomienia. Buildy Windows nie są podpisane i SmartScreen ostrzeże; automatyczne aktualizacje w Windows są domyślnie wyłączone i nie były testowane na prawdziwym Windows. Serwer działa jako kontener: przypnij obraz po digest w instalatorze i sprawdź `SHA256SUMS` wydania, jeśli pobierasz je ręcznie. Podpisywanie instalatorów certyfikatami Apple i Windows oraz podpisywanie obrazu serwera pojawią się w przyszłych aktualizacjach.

### Mity

**„Pół dnia idzie na rozwiązywanie konfliktów.”** Konflikty rozwiązuje automatycznie agent odpowiedzialny za zadanie, i to dopiero po tym, jak Gora ustawiła już w kolejce zadania o nakładających się zadeklarowanych zakresach. Konflikty logiczne, których merge tekstowy nie widzi, pokryje kolejka merge testująca łączny wynik, planowana w najbliższych aktualizacjach; do tego czasu odpowiedzią jest „Cofnij” i lepszy podział, a nie ręczny rebase.

**„Multi-agent to puste gadanie, jeśli nie da się edytować jednego pliku naraz.”** Gora nawet nie próbuje pozwolić dwóm agentom pisać do tego samego pliku jednocześnie. Ustawia ich w kolejce, co jest tańsze i bezpieczniejsze niż scalanie dwóch żywych edycji: równolegle idzie praca nad niezależnymi plikami, a pliki wspólne – jeden po drugim.

## Plan rozwoju

| Kiedy | Co |
|---|---|
| Dalej | Gotowy APK na Androida w Releases, po redesignie klienta mobilnego |
| Dalej | Podpisane i notaryzowane wersje na macOS; podpisany instalator Windows |
| Dalej | Obraz serwera publikowany przy każdym tagu wydania |
| Dalej | Kolejka merge testująca łączne zmiany przed automatycznym mergem |
| Dalej | Własny blok portów i jednorazowa baza danych na zadanie |
| Dalej | Podpisany obraz serwera |

Szczegóły w [ROADMAP.md](ROADMAP.md).

## Współtworzenie

Pull requesty są mile widziane. Przeczytaj [CONTRIBUTING.md](CONTRIBUTING.md); wkład z zewnątrz wymaga podpisania [CLA](CLA.md). Przestrzegaj [Kodeksu postępowania](CODE_OF_CONDUCT.md). Błędy i pomysły: [otwórz issue](https://github.com/coytx/gora/issues). Problemy z bezpieczeństwem: [SECURITY.md](SECURITY.md). Agenci programistyczni: [AGENTS.md](AGENTS.md).

## Licencja

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): można swobodnie używać, badać, modyfikować i udostępniać. Jeśli rozpowszechniasz Gorę lub pozwalasz innym korzystać ze zmodyfikowanej wersji przez sieć, udostępnij im swój kod źródłowy na licencji AGPL.
- **Licencja komercyjna** ([COMMERCIAL.md](COMMERCIAL.md)): dla zastrzeżonych modyfikacji, osadzenia w zamkniętym produkcie lub oferowania Gory jako usługi bez udostępniania kodu. Kontakt: [partners@dopnex.com](mailto:partners@dopnex.com).

Części Gory pochodzą z projektu 1Code (21st.dev) na licencji Apache-2.0; informacje w [NOTICE](NOTICE). Komponenty zewnętrzne zachowują własne licencje. Nazwy i znaki Gora oraz znak węża należą do Coytx & Dopnex. Gora nie jest powiązana z Anthropic, OpenAI, Moonshot AI, Cursor ani żadną inną firmą, której produkty może łączyć; wszystkie nazwy należą do ich właścicieli.

---

<p align="center"><sub>Stworzone w Armenii i Rosji &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
