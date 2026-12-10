<h1 align="center"><img src="docs/assets/golem-hero.png" width="72" alt=""><br>Gora</h1>

<p align="center"><b>Orquestrador auto-hospedado para agentes de programação com IA.</b><br>
Um pedido vira um plano. Claude Code, Codex, Kimi e modelos locais o executam em paralelo no seu servidor. Você responde às perguntas deles pelo celular e desfaz o que não gostar.</p>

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
  <b>Português</b> &middot;
  <a href="README.pl.md">Polski</a> &middot;
  <a href="README.nl.md">Nederlands</a> &middot;
  <a href="README.uk.md">Українська</a> &middot;
  <a href="README.cs.md">Čeština</a> &middot;
  <a href="README.sv.md">Svenska</a>
</p>

<p align="center"><sub>O inglês é a versão de referência; as traduções podem ficar para trás.</sub></p>

<p align="center">
  <img src="docs/assets/readme/gif-hero.gif" alt="Um pedido é digitado, cinco tarefas aparecem, a pergunta de um agente se abre, o cartão de resultado é mostrado" width="100%">
</p>

O Gora é um aplicativo de código aberto para desktop, web e Android, apoiado em um servidor que você mesmo executa. Você descreve um objetivo no chat; um planejador o divide em até 50 tarefas com dependências; cada tarefa roda como um agente próprio em seu próprio branch git, 8 por vez por padrão.

- **Suas assinaturas, qualquer fornecedor.** Planos Claude, ChatGPT e Kimi, chaves de API e modelos locais lado a lado. Quando um atinge o limite, a tarefa continua no próximo motor, na ordem que você definiu.
- **Os agentes perguntam, você decide.** Uma pergunta chega como cartão no celular ou no Telegram. O trabalho concluído é aplicado, com Desfazer em um clique.
- **Nada sai do seu servidor.** Sem análise de uso, sem relatórios de erro, sem backend hospedado. Código, arquivos e tokens ficam em um único diretório do qual você faz backup.

**Estado:** 0.0.x, usado diariamente pelos autores, espere arestas. Não há app para iPhone; os builds não são assinados.

## Início rápido

Você precisa de uma máquina Linux com SSH (um VPS ou servidor doméstico) e de pelo menos um destes: assinatura Claude, ChatGPT ou Kimi, uma chave de API ou um modelo local.

1. **Instale o aplicativo.** Baixe para macOS, Windows ou Linux em [Releases](https://github.com/coytx/gora/releases). Os builds não são assinados: no macOS, clique com o botão direito e Abrir (ou `xattr -dr com.apple.quarantine /Applications/Gora.app`); no Windows, Mais informações e Executar assim mesmo. Cada release traz o `SHA256SUMS`.
2. **Instale o servidor.** No app, conecte-se por SSH à sua máquina Linux. O Gora a verifica, instala o Docker se faltar, baixa `ghcr.io/coytx/gora-server`, inicia e faz o pareamento, mostrando cada passo ([detalhes](deploy/installer/README.md)).
3. **Conecte um motor e envie um pedido.** Entre em um provedor ou adicione uma chave, abra um projeto e escreva o que quer construir.

<details>
<summary>Servidor manual (Docker Compose)</summary>

```bash
git clone https://github.com/coytx/gora.git && cd gora
mkdir -p ~/gora-data/{profile,files,vault-staging,secrets}
echo "GORA_PAIR_INTERNAL_SECRET=$(openssl rand -hex 32)" > ~/gora-data/secrets/gora-server.env
chmod 600 ~/gora-data/secrets/gora-server.env
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.116 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
  docker compose -p gora -f deploy/installer/compose.universal.yml up -d
```

O servidor escuta apenas em `127.0.0.1:4820`. Acesse por um túnel SSH (`ssh -L 4820:127.0.0.1:4820 you@your-server`), WireGuard ou Tailscale, ou um proxy reverso com TLS. Nunca exponha a porta 4820 diretamente.
</details>

<details>
<summary>Compilar o app desktop a partir do código-fonte</summary>

Requer Node.js 22+ com npm, Python 3 (com `setuptools` no Python 3.12+) e uma toolchain C/C++. No macOS: Xcode Command Line Tools com a licença aceita.

```bash
git clone https://github.com/coytx/gora.git && cd gora
npm install                # rebuilds better-sqlite3 and node-pty for Electron
npm run claude:download    # opcional: binário do Claude Code, só para o modo agente do Claude
npm run dev
```
</details>

<details>
<summary>Web, Android, Telegram</summary>

- **Web:** `npm run build:web:app`, depois `GORA_WEB_SERVER=http://127.0.0.1:4820 npm run serve:web`. Via HTTPS ele se instala como aplicativo ([docs/web-pwa.md](docs/web-pwa.md)).
- **Android:** um APK pronto está previsto para **2026-12-12**. Até lá, compile a partir de [android/](android/README.md) (`npm ci`, `npm run build:apk`) e faça o pareamento pelo código QR mostrado no app desktop.
- **Telegram:** crie um bot com @BotFather, cole o token nas configurações e faça o pareamento com um código de uso único. Papéis e comandos: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Recursos

### Um pedido, vários agentes ao mesmo tempo

O planejador escreve tarefas com dependências; as independentes começam juntas, e as que mexem nos mesmos arquivos esperam umas pelas outras. Cada tarefa tem seu próprio branch git e worktree, e seu próprio motor: Claude Code, Codex, Kimi, outro agente ACP, um endpoint compatível com OpenAI ou um modelo local.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Um pedido é enviado, as tarefas aparecem uma após a outra, um clique abre os passos ao vivo de uma tarefa do Codex" width="100%">

### As perguntas chegam ao seu celular

Um agente que precisa de uma decisão pergunta e espera. A pergunta aparece no celular como um cartão com botões de resposta, assim o trabalho não para até você voltar à mesa.

<img src="docs/assets/readme/gif-phone.gif" alt="O celular mostra duas tarefas aguardando decisão; tocar em Responder abre o chat" width="100%">

### Um mapa do seu código, desenhado a partir do código

O Gora analisa o projeto e desenha endpoints, serviços e tabelas, quem chama quem, com diagramas de sequência. Há extratores para Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy e Zod. Os agentes leem o mesmo mapa.

<img src="docs/assets/readme/gif-structure.gif" alt="O mapa do código, a grade de processos e um diagrama de sequência do fluxo Orders" width="100%">

### Pré-visualização e revisão ao lado do chat

Rode o servidor de desenvolvimento ao lado do chat, confira em tamanhos de celular, tablet e notebook, escolha um elemento e peça a um agente que o altere. O trabalho concluído é aplicado; o diff está lá se quiser ler, e Desfazer o reverte.

<img src="docs/assets/readme/gif-preview.gif" alt="O painel de pré-visualização nos tamanhos Auto, Phone, Tablet e Laptop" width="100%">

### Automações

Execute um prompt em um horário ou diante de um evento, por exemplo um novo commit no branch principal.

<img src="docs/assets/readme/gif-automations.gif" alt="O diálogo «Nova automação»; o gatilho muda de horário para evento" width="100%">

## Também incluído

- **Limites em um só lugar.** A barra de limites mostra todas as suas assinaturas juntas; quando uma enche, a tarefa passa para o próximo motor.
- **Canvas de design.** Os agentes desenham telas, importam do Figma por um plugin e as conferem com um perfil de marca.
- **Telegram.** Converse com os agentes e responda às perguntas deles com botões. Com o Telegram Business, o bot atende clientes e envia cartões de leads para você ([docs](docs/telegram-bot.md)).
- **Agente no seu Mac (somente macOS).** Arquivos, terminal, apps e tela, cada um uma permissão separada que você concede, cada ação registrada, Stop a qualquer momento.
- **Plugins e MCP.** Pacotes de skills e servidores MCP; adicione seus próprios servidores, skills e comandos slash.
- **Espaço de trabalho.** Calendário, finanças, pessoas, notas, quadros, memória compartilhada entre agentes, um cofre criptografado e um disco de arquivos.
- **E mais:** modo de plano e subagentes, terminal integrado e visualizador de arquivos, ditado por voz, uma ferramenta de linha de comando `gora` para agentes no servidor, Studio para imagens, vídeo e som.
- **12 idiomas de interface.** Russo, inglês, alemão, francês, espanhol, italiano, português, polonês, holandês, ucraniano, tcheco, sueco. O cliente web se instala como app; o Android faz o pareamento por código QR.

| Motor | Conecta-se por |
|---|---|
| Claude Code | assinatura ou chave de API |
| Codex | assinatura ChatGPT ou chave de API |
| Kimi | assinatura ou chave de API |
| Cursor, OpenCode, Qwen | a CLI deles |
| Qualquer endpoint compatível com OpenAI, modelos locais | sua URL e sua chave |
| Agentes ACP personalizados | um comando que você configura |

## Como funciona

`pedido → plano (≤ 50 tarefas, dependências) → agentes em paralelo (um branch cada) → perguntas para você → aplicar → Desfazer`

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

O servidor planeja, inicia agentes, mantém as execuções deles enquanto seu notebook dorme e guarda tudo em um único diretório de perfil (banco SQLite, arquivos, cofre, logs de execução) do qual você faz backup como de qualquer banco. As assinaturas funcionam pela ferramenta oficial de cada provedor e pelo seu próprio login; as credenciais ficam no seu servidor.

## O Gora é para você?

**Sim, se** você paga por mais de uma assinatura de IA, quer agentes trabalhando com o notebook fechado e quer código e tokens na sua própria máquina.

**Ainda não, se você quer:**

- um editor com autocompletar de IA (o Gora não tem; use-o ao lado da sua IDE);
- agentes na nuvem de outra pessoa sem hospedar nada (você precisa de um servidor);
- um app para iPhone (só existe o cliente web);
- instaladores assinados (no roadmap).

O Gora só fala com serviços que você configura: provedores de agentes e endpoints de modelos com suas próprias chaves, seu servidor e, se você ativar, CDNs públicas opcionais. A IA só toca seu computador pelas ferramentas que você concede.

## Roadmap

| Quando | O quê |
|---|---|
| Até 2026-12-12 | APK Android pronto em Releases |
| Depois | Builds de macOS assinados e notarizados; instalador do Windows assinado |
| Depois | Imagem do servidor publicada a cada tag de release |

Detalhes em [ROADMAP.md](ROADMAP.md).

## Contribuir

Pull requests são bem-vindos. Leia [CONTRIBUTING.md](CONTRIBUTING.md); contribuições externas exigem a assinatura do [CLA](CLA.md). Siga o [Código de Conduta](CODE_OF_CONDUCT.md). Bugs e ideias: [abra uma issue](https://github.com/coytx/gora/issues). Problemas de segurança: [SECURITY.md](SECURITY.md). Agentes de programação: [AGENTS.md](AGENTS.md).

## Licença

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): livre para usar, estudar, modificar e compartilhar. Se você distribuir o Gora ou deixar outros usarem uma versão modificada pela rede, ofereça a eles seu código-fonte sob a AGPL.
- **Licença comercial** ([COMMERCIAL.md](COMMERCIAL.md)): para modificações proprietárias, incorporação em um produto fechado ou oferta do Gora como serviço sem compartilhar o código-fonte. Contato: [partners@dopnex.com](mailto:partners@dopnex.com).

Partes do Gora derivam do projeto Apache-2.0 1Code, da 21st.dev; os avisos estão em [NOTICE](NOTICE). Componentes de terceiros mantêm suas próprias licenças. Os nomes e marcas Gora e o golem pertencem à Coytx & Dopnex. O Gora não é afiliado à Anthropic, OpenAI, Moonshot AI, Cursor nem a qualquer outra empresa cujo produto possa conectar; todos os nomes pertencem aos seus donos.

---

<p align="center"><sub>Feito na Armênia e na Rússia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
