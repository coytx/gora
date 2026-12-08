<h1 align="center"><img src="docs/assets/golem-hero.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Orchestrateur auto-hébergé pour agents de programmation IA.</b><br>
Une demande devient un plan. Claude Code, Codex, Kimi et des modèles locaux l'exécutent en parallèle sur votre serveur. Vous répondez à leurs questions depuis votre téléphone et annulez tout ce qui ne vous plaît pas.</p>

<p align="center">
  <a href="https://github.com/coytx/gora/releases"><img alt="Release" src="https://img.shields.io/github/v/release/coytx/gora?include_prereleases"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0-only" src="https://img.shields.io/badge/license-AGPL--3.0--only-blue"></a>
</p>

<p align="center">
  <a href="README.md">English</a> &middot;
  <a href="README.ru.md">Русский</a> &middot;
  <a href="README.de.md">Deutsch</a> &middot;
  <b>Français</b> &middot;
  <a href="README.es.md">Español</a> &middot;
  <a href="README.it.md">Italiano</a> &middot;
  <a href="README.pt.md">Português</a> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>L'anglais fait foi ; les traductions peuvent avoir du retard.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Une demande est saisie, cinq tâches apparaissent, la question d'un agent s'ouvre, la carte de résultat s'affiche" width="100%">
</p>

Gora est une application open source pour bureau, web et Android, adossée à un serveur que vous hébergez vous-même. Vous décrivez un objectif dans le chat ; un planificateur le découpe en jusqu'à 50 tâches avec dépendances ; chaque tâche s'exécute comme un agent distinct sur sa propre branche git, 8 à la fois par défaut.

- **Vos abonnements, n'importe quel fournisseur.** Forfaits Claude, ChatGPT et Kimi, clés d'API et modèles locaux côte à côte. Quand l'un atteint sa limite, la tâche continue sur le moteur suivant, dans l'ordre que vous avez fixé.
- **Les agents demandent, vous décidez.** Une question arrive sous forme de carte sur votre téléphone ou dans Telegram. Le travail terminé est appliqué, avec Annuler en un clic.
- **Rien ne quitte votre serveur.** Pas d'analytique, pas de rapports d'erreur, pas de backend hébergé. Code, fichiers et jetons restent dans un seul dossier que vous sauvegardez.

**État :** 0.0.x, utilisé chaque jour par ses auteurs, des aspérités sont à prévoir. Pas d'app iPhone ; les builds ne sont pas signés.

## Démarrage rapide

Il vous faut une machine Linux avec SSH (un VPS ou un serveur maison) et au moins l'un de ces éléments : un abonnement Claude, ChatGPT ou Kimi, une clé d'API, ou un modèle local.

1. **Installez l'application.** Téléchargez-la pour macOS, Windows ou Linux sur [Releases](https://github.com/coytx/gora/releases). Les builds ne sont pas signés : sous macOS, clic droit puis Ouvrir (ou `xattr -dr com.apple.quarantine /Applications/Gora.app`) ; sous Windows, Informations complémentaires puis Exécuter quand même. `SHA256SUMS` est joint à chaque release.
2. **Installez le serveur.** Dans l'application, connectez-vous à votre machine Linux en SSH. Gora la vérifie, installe Docker si besoin, récupère `ghcr.io/coytx/gora-server`, le démarre et l'appaire, en montrant chaque étape ([détails](deploy/installer/README.md)).
3. **Connectez un moteur et envoyez une demande.** Connectez-vous à un fournisseur ou ajoutez une clé, ouvrez un projet et écrivez ce que vous voulez construire.

<details>
<summary>Serveur à la main (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.115 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

Le serveur écoute uniquement sur `127.0.0.1:4820`. Accédez-y par un tunnel SSH (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard ou Tailscale, ou un reverse proxy TLS. N'exposez jamais directement le port 4820.
</details>

<details>
<summary>Compiler l'application de bureau depuis les sources</summary>

Nécessite Node.js 22+ avec npm, Python 3 (avec `setuptools` à partir de Python 3.12) et une chaîne de compilation C/C++. Sous macOS : Xcode Command Line Tools avec la licence acceptée.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # facultatif : binaire Claude Code, uniquement pour le mode agent Claude
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, puis `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. En HTTPS, elle s'installe comme une application ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** un APK précompilé est prévu pour le **2026-12-12**. D'ici là, compilez-le depuis [android/](android/README.md) (`npm ci`, `npm run build:apk`) et appairez-le avec le code QR affiché dans l'application de bureau.
- **Telegram:** créez un bot avec @BotFather, collez le jeton dans les réglages et appairez avec un code à usage unique. Rôles et commandes : [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Fonctionnalités

### Une demande, plusieurs agents à la fois

Le planificateur écrit des tâches avec dépendances ; les tâches indépendantes démarrent ensemble, et celles qui touchent aux mêmes fichiers s'attendent. Chaque tâche a sa propre branche git, son worktree et son propre moteur : Claude Code, Codex, Kimi, un autre agent ACP, un point d'accès compatible OpenAI ou un modèle local.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Une demande est envoyée, les tâches apparaissent l'une après l'autre, un clic ouvre les étapes en direct d'une tâche Codex" width="100%">

### Les questions arrivent sur votre téléphone

Un agent qui a besoin d'une décision pose sa question et attend. Elle s'affiche sur le téléphone sous forme de carte avec des boutons de réponse : le travail n'attend pas votre retour au bureau.

<img src="docs/assets/readme/gif-phone.gif" alt="Le téléphone montre deux tâches en attente de décision ; toucher Répondre ouvre le chat" width="100%">

### Une carte de votre code, dessinée à partir du code

Gora analyse le projet et dessine les endpoints, services et tables, qui appelle qui, avec des diagrammes de séquence. Des extracteurs existent pour Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy et Zod. Les agents lisent la même carte.

<img src="docs/assets/readme/gif-structure.gif" alt="La carte du code, la grille des processus et un diagramme de séquence du flux Orders" width="100%">

### Aperçu et revue à côté du chat

Lancez le serveur de dev à côté du chat, vérifiez-le en tailles téléphone, tablette et portable, choisissez un élément et demandez à un agent de le modifier. Le travail terminé est appliqué ; le diff est là si vous voulez le lire, et Annuler le défait.

<img src="docs/assets/readme/gif-preview.gif" alt="Le volet d'aperçu aux tailles Auto, Phone, Tablet et Laptop" width="100%">

### Automatisations

Lancez un prompt selon un horaire ou sur un événement, par exemple un nouveau commit sur la branche principale.

<img src="docs/assets/readme/gif-automations.gif" alt="La boîte de dialogue « Nouvelle automatisation » ; le déclencheur passe d'un horaire à un événement" width="100%">

## Aussi inclus

- **Limites au même endroit.** La barre des limites montre tous vos abonnements ensemble ; quand l'un est plein, la tâche passe au moteur suivant.
- **Canevas de design.** Les agents dessinent des écrans, importent depuis Figma via un plugin et les comparent à un profil de marque.
- **Telegram.** Parlez aux agents et répondez à leurs questions avec des boutons. Avec Telegram Business, le bot répond aux clients et vous envoie des cartes de prospects ([docs](docs/telegram-bot.md)).
- **Agent sur votre Mac (macOS uniquement).** Fichiers, terminal, applications et écran, chacun une autorisation distincte de votre part, chaque action journalisée, Stop à tout moment.
- **Plugins et MCP.** Lots de skills et de serveurs MCP ; ajoutez vos propres serveurs, skills et commandes slash.
- **Espace de travail.** Calendrier, finances, contacts, notes, tableaux, mémoire partagée entre agents, coffre chiffré et disque de fichiers.
- **Et aussi :** mode plan et sous-agents, terminal intégré et visionneuse de fichiers, dictée vocale, un outil en ligne de commande `gora` pour les agents du serveur, Studio pour l'image, la vidéo et le son.
- **12 langues d'interface.** Russe, anglais, allemand, français, espagnol, italien, portugais, polonais, néerlandais, ukrainien, tchèque, suédois. Le client web s'installe comme une application ; Android s'appaire par code QR.

| Moteur | Connexion |
|---|---|
| Claude Code | abonnement ou clé d'API |
| Codex | abonnement ChatGPT ou clé d'API |
| Kimi | abonnement ou clé d'API |
| Cursor, OpenCode, Qwen | leur propre CLI |
| Tout point d'accès compatible OpenAI, modèles locaux | votre URL et votre clé |
| Agents ACP personnalisés | une commande que vous configurez |

## Comment ça marche

`demande → plan (≤ 50 tâches, dépendances) → agents en parallèle (une branche chacun) → questions pour vous → appliquer → Annuler`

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

Le serveur planifie, lance les agents, maintient leurs exécutions pendant que votre portable dort, et stocke tout dans un seul dossier de profil (base SQLite, fichiers, coffre, journaux d'exécution) que vous sauvegardez comme n'importe quelle base. Les abonnements passent par l'outil officiel de chaque fournisseur et votre propre connexion ; les identifiants restent sur votre serveur.

## Gora est-il fait pour vous ?

**Oui, si** vous payez plus d'un abonnement IA, voulez que des agents travaillent portable fermé, et voulez garder code et jetons sur votre propre machine.

**Pas encore, si vous voulez :**

- un éditeur avec autocomplétion IA (Gora n'en a pas ; utilisez-le à côté de votre IDE) ;
- des agents dans le cloud de quelqu'un d'autre sans rien héberger (il vous faut un serveur) ;
- une app iPhone (il n'y a que le client web) ;
- des installateurs signés (prévus dans la feuille de route).

Gora ne contacte que les services que vous configurez : fournisseurs d'agents et points d'accès de modèles avec vos propres clés, votre serveur, et des CDN publics facultatifs si vous les activez. L'IA ne touche votre ordinateur qu'à travers les outils que vous autorisez.

## Feuille de route

| Quand | Quoi |
|---|---|
| D'ici le 2026-12-12 | APK Android précompilé dans Releases |
| Ensuite | Builds macOS signés et notarisés ; installateur Windows signé |
| Ensuite | Image serveur publiée à chaque tag de release |

Détails dans [ROADMAP.md](ROADMAP.md).

## Contribuer

Les pull requests sont les bienvenues. Lisez [CONTRIBUTING.md](CONTRIBUTING.md) ; les contributions extérieures exigent la signature du [CLA](CLA.md). Merci de respecter le [Code de conduite](CODE_OF_CONDUCT.md). Bugs et idées : [ouvrez une issue](https://github.com/coytx/gora/issues). Problèmes de sécurité : [SECURITY.md](SECURITY.md). Agents de programmation : [AGENTS.md](AGENTS.md).

## Licence

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): libre d'utilisation, d'étude, de modification et de partage. Si vous distribuez Gora ou laissez d'autres utiliser une version modifiée via un réseau, offrez-leur votre code source sous AGPL.
- **Licence commerciale** ([COMMERCIAL.md](COMMERCIAL.md)): pour des modifications propriétaires, l'intégration dans un produit fermé ou la proposition de Gora comme service sans partager le code source. Contact : [partners@dopnex.com](mailto:partners@dopnex.com).

Des parties de Gora dérivent du projet Apache-2.0 1Code de 21st.dev ; les mentions figurent dans [NOTICE](NOTICE). Les composants tiers conservent leurs propres licences. Les noms et marques Gora et le golem appartiennent à Coytx & Dopnex. Gora n'est affilié ni à Anthropic, ni à OpenAI, ni à Moonshot AI, ni à Cursor, ni à aucune autre société dont il peut connecter les produits ; tous les noms appartiennent à leurs propriétaires.

---

<p align="center"><sub>Fait en Arménie et en Russie &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
