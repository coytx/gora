<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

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
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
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
- **Android:** un APK précompilé arrivera après la refonte du client mobile. D'ici là, compilez-le depuis [android/](android/README.md) (`npm ci`, `npm run build:apk`) et appairez-le avec le code QR affiché dans l'application de bureau.
- **Telegram:** créez un bot avec @BotFather, collez le jeton dans les réglages et appairez avec un code à usage unique. Rôles et commandes : [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Fonctionnalités

### Une demande, plusieurs agents à la fois

Le planificateur écrit des tâches avec dépendances ; les tâches indépendantes démarrent ensemble, et celles qui touchent aux mêmes fichiers s'attendent. Chaque tâche a sa propre branche git, son worktree et son propre moteur : Claude Code, Codex, Kimi, un autre agent ACP, un point d'accès compatible OpenAI ou un modèle local.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Une demande est envoyée, les tâches apparaissent l'une après l'autre, un clic ouvre les étapes en direct d'une tâche Codex" width="100%">

### Les questions arrivent sur votre téléphone

Un agent qui a besoin d'une décision pose sa question et attend. Elle s'affiche sur le téléphone sous forme de carte avec des boutons de réponse : le travail n'attend pas votre retour au bureau.

<img src="docs/assets/readme/gif-phone.gif" alt="Le téléphone montre deux tâches en attente de décision ; toucher Répondre ouvre le chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Quatre écrans de téléphone : liste des projets, menu d'un projet, agents au travail et maquettes du site d'une boulangerie" width="100%">

<sub>Le client Android repensé : projets, contenu d'un projet, agents au travail et maquettes. Son code source n'est pas encore dans <code>android/</code> et son interface est pour l'instant en russe.</sub>

### Une carte de votre code, dessinée à partir du code

Gora analyse le projet et dessine les endpoints, services et tables, qui appelle qui, avec des diagrammes de séquence. Des extracteurs existent pour Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy et Zod. Les agents lisent la même carte.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="La carte du code dans la version actuelle : application, endpoints, tables, service externe et appels entre eux" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="La carte du code, la grille des processus et un diagramme de séquence du flux Orders" width="100%">

### Schéma : dessiner les écrans avant de les coder

À côté de la carte, l'onglet « Schéma » contient un canevas de design. Les agents y dessinent les écrans d'un projet : versions ordinateur et téléphone côte à côte, regroupées en sections et composées à partir du kit d'interface du projet. Les couleurs et les polices sont définies dans la marque du projet. Vous pouvez déplacer les éléments à la main, demander une modification à l'IA et approuver un écran avant qu'il ne devienne du code.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="À gauche, le chat d'un projet avec la question d'un agent ; à droite, la page de commande dessinée" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="Le canevas : calques, page de commande et paiement en versions ordinateur et téléphone, marque du projet avec ses couleurs et ses polices" width="100%">

### Aperçu et revue à côté du chat

Lancez le serveur de dev à côté du chat, vérifiez-le en tailles téléphone, tablette et portable, choisissez un élément et demandez à un agent de le modifier. Le travail terminé est appliqué ; le diff est là si vous voulez le lire, et Annuler le défait.

<img src="docs/assets/readme/gif-preview.gif" alt="Le volet d'aperçu aux tailles Auto, Phone, Tablet et Laptop" width="100%">

### Automatisations

Lancez un prompt selon un horaire ou sur un événement, par exemple un nouveau commit sur la branche principale.

<img src="docs/assets/readme/gif-automations.gif" alt="La boîte de dialogue « Nouvelle automatisation » ; le déclencheur passe d'un horaire à un événement" width="100%">

## Aussi inclus

- **Limites au même endroit.** La barre des limites montre tous vos abonnements ensemble ; quand l'un est plein, la tâche passe au moteur suivant.
- **Canevas de design.** Les agents dessinent des écrans dans un langage de scène compact, avec un kit de 29 composants d'application, 160 icônes et la police Geist ; un lint de mise en page, des captures en clair et en sombre et une passe de critique vérifient chaque board avant son affichage. L'éditeur ressemble à un outil de design et fonctionne comme tel, y compris sur téléphone. Import Figma via un plugin.
- **Telegram.** Parlez aux agents et répondez à leurs questions avec des boutons. Avec Telegram Business, le bot répond aux clients et vous envoie des cartes de prospects ([docs](docs/telegram-bot.md)).
- **Agent sur votre Mac (macOS uniquement).** Fichiers, terminal, applications et écran, chacun une autorisation distincte de votre part, chaque action journalisée, Stop à tout moment.
- **Plugins et MCP sur une seule page.** Lots de skills et de serveurs MCP avec l'état réel des serveurs ; chaque installation indique ce qui s'est passé. Ajoutez vos propres serveurs, skills et commandes slash.
- **Connexion avec GitHub.** Reliez votre compte dans les réglages (code d'appareil, aucun jeton à coller) et créez un projet directement depuis l'un de vos dépôts.
- **Projets privés.** Masquez un projet derrière un code PIN de 4 à 6 chiffres.
- **Votre propre IP de sortie.** Faites passer le trafic sortant du serveur par votre propre VDS ; Gora le configure en SSH et affiche l'état dans la barre d'état.
- **Entretien.** Un nettoyage nocturne supprime les worktrees de tâches terminées, les conteneurs arrêtés et les artefacts périmés.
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

## FAQ

### Que se passe-t-il quand deux agents touchent le même fichier ?

Gora essaie de les empêcher de le faire en même temps. Quand l'agent principal crée une tâche, il indique les chemins qu'elle peut modifier (`scopePaths`). Si une nouvelle tâche d'écriture chevauche une tâche active (même fichier, ou chemin à l'intérieur du dossier de l'autre), Gora la place automatiquement après la précédente, et elle démarre toute seule quand celle-ci est terminée. Les tâches de plan en lecture seule ne sont jamais retardées, et une tâche en attente de votre réponse ne bloque personne.

Les limites : cela fonctionne sur les chemins déclarés par l'agent principal, au niveau des fichiers et dossiers, pas des lignes. Gora ne surveille pas ce qu'un agent modifie réellement ; une modification non déclarée n'est donc pas détectée ici. Ce n'est pas non plus un ordonnanceur global : une nouvelle tâche est comparée aux tâches déjà actives du même chat de projet. Si, à cause de chemins trop larges, un plan devient presque séquentiel, Gora le signale à l'agent principal, qui doit resserrer les chemins ou regrouper les fichiers partagés dans une seule tâche.

### Et si le même fichier est quand même modifié à deux endroits ?

Le conflit apparaît quand le travail terminé est fusionné dans la branche principale. Gora fusionne une tâche à la fois par projet, dans l'ordre de fin. Si la fusion entre en conflit, elle est annulée (la branche principale reste intacte) et l'agent de la tâche est prié une fois de fusionner la branche principale actuelle dans sa copie, de résoudre chaque chevauchement en respectant l'intention des deux côtés, de relancer ses vérifications et de rendre compte à nouveau. Gora refusionne ensuite le travail d'elle-même. Aucun humain n'est nécessaire ; si l'agent n'y arrive pas, la carte affiche les fichiers en conflit et le chat principal est prévenu.

### Qui vérifie le travail avant qu'il n'arrive sur main ? Le résultat combiné est-il testé ?

Chaque agent exécute ses propres vérifications dans son worktree avant de déclarer avoir terminé (typecheck, tests, ce que le projet définit dans `.gora/checks.yaml`). Les vérifications passent par un registre qui calcule l'empreinte des entrées : une vérification réussie n'est pas relancée tant que ses entrées ne changent pas, et un échec n'est jamais mis en cache.

Tester le résultat combiné de plusieurs tâches avant la fusion automatique (une file de fusion qui exécute vos tests sur la somme des changements et détecte les API incompatibles) arrivera dans l'une des prochaines mises à jour. En attendant, une fusion propre sur le texte mais incompatible sur le fond peut atteindre main. Ce qui existe à la place : l'agent principal doit, après les assistants, lancer lui-même les vérifications et réparer l'intégration ; les tâches avec `dependsOn` démarrent avec le travail terminé de leurs prédécesseurs déjà fusionné ; chaque fusion automatique est un commit à part avec un bouton « Annuler ». Un projet peut aussi passer en mode manuel, où vous relisez et acceptez chaque résultat vous-même.

### Et les migrations et les fichiers partagés qui n'appartiennent à personne ?

Il n'y a pas de verrou spécifique pour les migrations. Les mêmes mécanismes s'appliquent : déclarez le dossier des migrations dans le périmètre de la tâche qui en est responsable, et les tâches qui le déclarent aussi se placent derrière elle. Si votre propre changement casse un test ou une fixture hors de votre périmètre (par exemple une assertion sur la « dernière migration »), l'agent doit le corriger par la plus petite modification possible et la lister dans son rapport plutôt que de s'arrêter pour demander. Les questions sur l'argent, la suppression, la publication, les identifiants et tout ce qui est irréversible vous reviennent toujours.

### Faut-il rebaser à la main ?

Non. Le travail terminé est fusionné (merge, pas rebase) dans la branche principale automatiquement, avec un commit de fusion que « Annuler » inverse exactement. Si votre dossier principal contient des modifications non enregistrées, Gora fusionne à côté et ne touche jamais aux fichiers que vous éditez ; si le travail change justement ces fichiers, il attend que vous enregistriez. Seuls les projets en mode manuel exigent que vous cliquiez sur accepter.

### Les worktrees partagent-ils les ports et les bases de données ?

Les fichiers, non : chaque tâche a son propre worktree git. L'exécution reste partagée pour l'instant : les agents sur un serveur utilisent un démon Docker rootless et publient des ports de test dans une seule plage (20000-20999 par défaut). Un bloc de ports et une base de données jetable par tâche arriveront dans de futures mises à jour. Les agents doivent nommer leurs projets compose, fixer des limites de mémoire, éviter les ports fixes et arrêter leurs conteneurs en fin de test. Les tâches lourdes passent par une file partagée pour ne pas épuiser la mémoire, les conteneurs peuvent porter l'étiquette `gora.task` et sont supprimés à la fin de leur tâche, et un nettoyeur arrête les conteneurs de plus de 24 heures.

### Comment éviter, en général, que les worktrees se marchent dessus ?

Un worktree et une branche par tâche, des périmètres disjoints, un ordre automatique en cas de chevauchement, des assistants qui n'exécutent pas git ni n'installent de paquets dans le dossier d'un autre, une fusion à la fois par projet et des limites de ressources pour les processus des agents. Le reste relève de l'agent principal lorsqu'il découpe le travail.

### Est-il vrai que « la file est plus difficile que le parallélisme » ? Vais-je passer la moitié de la journée sur les conflits ?

La file est bien la partie difficile, et Gora couvre le cas courant : un chevauchement de périmètres déclarés devient un ordre. Le résultat dépend de la qualité du découpage ; l'agent principal doit donc préférer de nombreuses petites tâches aux chemins disjoints, n'utiliser `dependsOn` que lorsqu'une tâche lit réellement le résultat de sa prédécesseure (une tâche dépendante attend toute la chaîne) et commencer par une tâche de contrat partagé. En pratique, les conflits retournent à l'agent qui les a causés, pas à vous.

### Où tournent les agents ? Dois-je surveiller le serveur ?

Sur un serveur qui vous appartient (Linux, Docker). L'installateur met en place le serveur Gora, et un script d'hôte facultatif prépare un démon Docker rootless pour les agents, avec des plafonds de mémoire et de CPU et le nettoyeur mentionné. Avant une mise à jour du serveur, Gora passe en mode drain : les tâches en cours sauvegardent leur travail dans un commit WIP et se mettent en pause, rien de nouveau ne démarre, et les tâches reprennent d'elles-mêmes après le redémarrage. L'application mobile et le bureau se reconnectent au même serveur.

### Les installateurs sont-ils signés ? L'auto-hébergement est-il sûr ?

En partie. Les mises à jour elles-mêmes sont vérifiées : chaque version porte un manifeste signé en Ed25519 ; l'application contrôle la signature avec une clé intégrée, puis le sha256 et la taille du téléchargement, avant d'installer quoi que ce soit. Les installateurs, eux, ne sont pas encore signés avec des certificats Apple ou Windows. Les builds macOS issus de la CI sont signés ad hoc (sans Apple Developer ID), donc Gatekeeper vous demandera de confirmer le premier lancement. Les builds Windows ne sont pas signés et SmartScreen vous avertira ; les mises à jour automatiques sous Windows sont désactivées par défaut et n'ont pas été testées sur une vraie machine Windows. Le serveur tourne en conteneur : épinglez l'image par digest dans l'installateur et vérifiez le `SHA256SUMS` d'une version si vous la téléchargez à la main. La signature des installateurs avec des certificats Apple et Windows et la signature de l'image du serveur arriveront dans de futures mises à jour.

### Mythes

**« La moitié de la journée part en résolution de conflits. »** Les conflits sont résolus automatiquement par l'agent propriétaire de la tâche, et seulement après que Gora a déjà mis en ordre les tâches dont les périmètres déclarés se chevauchent. Les conflits logiques qu'une fusion textuelle ne voit pas seront couverts par la file de fusion qui teste le résultat combiné, prévue dans les prochaines mises à jour ; d'ici là, la réponse est « Annuler » et un meilleur découpage, pas un rebase manuel.

**« Le multi-agent, c'est du vent si l'on ne peut pas éditer un même fichier en même temps. »** Gora n'essaie pas de laisser deux agents écrire dans le même fichier simultanément. Elle les met en file, ce qui est moins coûteux et plus sûr que de fusionner deux modifications en direct : le travail en parallèle porte sur des fichiers indépendants, et les fichiers partagés passent l'un après l'autre.

## Feuille de route

| Quand | Quoi |
|---|---|
| Ensuite | APK Android précompilé dans Releases, après la refonte du client mobile |
| Ensuite | Builds macOS signés et notarisés ; installateur Windows signé |
| Ensuite | Image serveur publiée à chaque tag de release |
| Ensuite | File de fusion qui teste les changements combinés avant la fusion automatique |
| Ensuite | Bloc de ports dédié et base de données jetable par tâche |
| Ensuite | Image du serveur signée |

Détails dans [ROADMAP.md](ROADMAP.md).

## Contribuer

Les pull requests sont les bienvenues. Lisez [CONTRIBUTING.md](CONTRIBUTING.md) ; les contributions extérieures exigent la signature du [CLA](CLA.md). Merci de respecter le [Code de conduite](CODE_OF_CONDUCT.md). Bugs et idées : [ouvrez une issue](https://github.com/coytx/gora/issues). Problèmes de sécurité : [SECURITY.md](SECURITY.md). Agents de programmation : [AGENTS.md](AGENTS.md).

## Licence

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): libre d'utilisation, d'étude, de modification et de partage. Si vous distribuez Gora ou laissez d'autres utiliser une version modifiée via un réseau, offrez-leur votre code source sous AGPL.
- **Licence commerciale** ([COMMERCIAL.md](COMMERCIAL.md)): pour des modifications propriétaires, l'intégration dans un produit fermé ou la proposition de Gora comme service sans partager le code source. Contact : [partners@dopnex.com](mailto:partners@dopnex.com).

Des parties de Gora dérivent du projet Apache-2.0 1Code de 21st.dev ; les mentions figurent dans [NOTICE](NOTICE). Les composants tiers conservent leurs propres licences. Les noms et marques Gora et la marque du serpent appartiennent à Coytx & Dopnex. Gora n'est affilié ni à Anthropic, ni à OpenAI, ni à Moonshot AI, ni à Cursor, ni à aucune autre société dont il peut connecter les produits ; tous les noms appartiennent à leurs propriétaires.

---

<p align="center"><sub>Fait en Arménie et en Russie &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
