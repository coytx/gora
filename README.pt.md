<h1 align="center"><img src="docs/assets/gora-logo.png" width="72" alt=""><br>Gora</h1>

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
GORA_IMAGE=ghcr.io/coytx/gora-server:0.0.121 GORA_UID=$(id -u) GORA_GID=$(id -g) GORA_DATA_DIR=$HOME/gora-data \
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
- **Android:** um APK pronto virá depois do redesign do cliente móvel. Até lá, compile a partir de [android/](android/README.md) (`npm ci`, `npm run build:apk`) e faça o pareamento pelo código QR mostrado no app desktop.
- **Telegram:** crie um bot com @BotFather, cole o token nas configurações e faça o pareamento com um código de uso único. Papéis e comandos: [docs/telegram-bot.md](docs/telegram-bot.md).
</details>

## Recursos

### Um pedido, vários agentes ao mesmo tempo

O planejador escreve tarefas com dependências; as independentes começam juntas, e as que mexem nos mesmos arquivos esperam umas pelas outras. Cada tarefa tem seu próprio branch git e worktree, e seu próprio motor: Claude Code, Codex, Kimi, outro agente ACP, um endpoint compatível com OpenAI ou um modelo local.

<img src="docs/assets/readme/gif-orchestration.gif" alt="Um pedido é enviado, as tarefas aparecem uma após a outra, um clique abre os passos ao vivo de uma tarefa do Codex" width="100%">

### As perguntas chegam ao seu celular

Um agente que precisa de uma decisão pergunta e espera. A pergunta aparece no celular como um cartão com botões de resposta, assim o trabalho não para até você voltar à mesa.

<img src="docs/assets/readme/gif-phone.gif" alt="O celular mostra duas tarefas aguardando decisão; tocar em Responder abre o chat" width="100%">

<img src="docs/assets/readme/shot-phone.webp" alt="Quatro ecrãs de telefone: lista de projetos, menu de um projeto, agentes a trabalhar e maquetes do site de uma padaria" width="100%">

<sub>O cliente Android redesenhado: projetos, tudo o que há dentro de um projeto, agentes a trabalhar e maquetes. O seu código-fonte ainda não está em <code>android/</code> e, por agora, a interface está em russo.</sub>

### Um mapa do seu código, desenhado a partir do código

O Gora analisa o projeto e desenha endpoints, serviços e tabelas, quem chama quem, com diagramas de sequência. Há extratores para Hono, Next.js, Fastify, Express, Flask, FastAPI, Drizzle, Prisma, SQLAlchemy e Zod. Os agentes leem o mesmo mapa.

<img src="docs/assets/readme/shot-blueprint-map.webp" alt="O mapa do código na versão atual: aplicação, endpoints, tabelas, um serviço externo e as chamadas entre eles" width="100%">

<img src="docs/assets/readme/gif-structure.gif" alt="O mapa do código, a grade de processos e um diagrama de sequência do fluxo Orders" width="100%">

### Esquema: primeiro desenham-se os ecrãs, depois escreve-se o código

Ao lado do mapa, o separador «Esquema» tem uma tela de design. É aí que os agentes desenham os ecrãs do projeto: versões de computador e de telefone lado a lado, agrupadas em secções e montadas com o kit de interface do próprio projeto. As cores e os tipos de letra ficam na marca do projeto. Pode mover elementos à mão, pedir uma alteração à IA e aprovar um ecrã antes de este se tornar código.

<img src="docs/assets/readme/shot-blueprint-chat.webp" alt="À esquerda, o chat de um projeto com a pergunta de um agente; à direita, a página de encomendas desenhada" width="100%">

<img src="docs/assets/readme/shot-blueprint-canvas.webp" alt="A tela de design: camadas, página de encomendas e finalização em tamanhos de computador e telefone, e a marca do projeto com cores e tipos de letra" width="100%">

### Pré-visualização e revisão ao lado do chat

Rode o servidor de desenvolvimento ao lado do chat, confira em tamanhos de celular, tablet e notebook, escolha um elemento e peça a um agente que o altere. O trabalho concluído é aplicado; o diff está lá se quiser ler, e Desfazer o reverte.

<img src="docs/assets/readme/gif-preview.gif" alt="O painel de pré-visualização nos tamanhos Auto, Phone, Tablet e Laptop" width="100%">

### Automações

Execute um prompt em um horário ou diante de um evento, por exemplo um novo commit no branch principal.

<img src="docs/assets/readme/gif-automations.gif" alt="O diálogo «Nova automação»; o gatilho muda de horário para evento" width="100%">

## Também incluído

- **Limites em um só lugar.** A barra de limites mostra todas as suas assinaturas juntas; quando uma enche, a tarefa passa para o próximo motor.
- **Canvas de design.** Os agentes desenham telas em uma linguagem de cena compacta, com um kit de 29 componentes de app, 160 ícones e a fonte Geist; um lint de layout, capturas em claro e escuro e uma passada de crítica verificam cada board antes de ele ser mostrado. O editor tem a aparência e o funcionamento de uma ferramenta de design, também no celular. Importação do Figma por um plugin.
- **Telegram.** Converse com os agentes e responda às perguntas deles com botões. Com o Telegram Business, o bot atende clientes e envia cartões de leads para você ([docs](docs/telegram-bot.md)).
- **Agente no seu Mac (somente macOS).** Arquivos, terminal, apps e tela, cada um uma permissão separada que você concede, cada ação registrada, Stop a qualquer momento.
- **Plugins e MCP em uma só página.** Pacotes de skills e servidores MCP com o status real dos servidores; cada instalação diz o que aconteceu. Adicione seus próprios servidores, skills e comandos slash.
- **Entrar com GitHub.** Conecte sua conta nas configurações (código de dispositivo, sem colar token) e crie um projeto direto de um dos seus repositórios.
- **Projetos privados.** Oculte um projeto atrás de um PIN de 4 a 6 dígitos.
- **Seu próprio IP de saída.** Envie o tráfego de saída do servidor pelo seu próprio VDS; o Gora configura isso por SSH e mostra o status na barra de status.
- **Manutenção.** Uma limpeza noturna remove worktrees de tarefas concluídas, contêineres parados e artefatos obsoletos.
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

## FAQ

### O que acontece quando dois agentes mexem no mesmo arquivo?

O Gora tenta impedir que façam isso ao mesmo tempo. Quando o agente principal cria uma tarefa, ele informa os caminhos que ela pode alterar (`scopePaths`). Se uma nova tarefa de escrita se sobrepõe a uma ativa (o mesmo arquivo, ou um caminho dentro da pasta da outra), o Gora a coloca automaticamente depois da anterior, e ela começa sozinha quando a outra termina. Tarefas de plano somente leitura nunca são atrasadas, e uma tarefa parada esperando sua resposta não bloqueia ninguém.

Os limites: isso funciona com os caminhos declarados pelo agente principal, no nível de arquivo e pasta, não de linha. O Gora não observa o que um agente realmente edita, então uma edição não declarada não é detectada aqui. Também não é um agendador global: uma tarefa nova é comparada com as tarefas já ativas do mesmo chat de projeto. Se, por caminhos amplos demais, um plano ficar quase sequencial, o Gora avisa o agente principal, que deve estreitar os caminhos ou reunir os arquivos compartilhados em uma só tarefa.

### E se o mesmo arquivo mudar mesmo assim em dois lugares?

O conflito aparece quando o trabalho concluído é integrado à branch principal. O Gora integra uma tarefa por vez em cada projeto, na ordem em que terminam. Se o merge entra em conflito, ele é abortado (a branch principal fica intacta) e o agente da própria tarefa é solicitado, uma vez, a fazer merge da branch principal atual na sua cópia, resolver cada sobreposição preservando a intenção dos dois lados, rodar de novo suas verificações e reportar a conclusão outra vez. Depois o Gora integra o trabalho novamente por conta própria. Não é preciso uma pessoa; se o agente não conseguir, o cartão mostra os arquivos em conflito e o chat principal é avisado.

### Quem verifica o trabalho antes de chegar à main? O resultado combinado é testado?

Cada agente de tarefa roda suas próprias verificações no seu worktree antes de reportar que terminou (typecheck, testes, o que o projeto definir em `.gora/checks.yaml`). As verificações passam por um registro que calcula a impressão digital das entradas: uma verificação aprovada não é repetida enquanto suas entradas não mudarem, e uma falha nunca é guardada em cache.

Testar o resultado combinado de várias tarefas antes do merge automático (uma fila de merge que roda seus testes sobre a soma das mudanças e pega APIs incompatíveis) chegará em uma das próximas atualizações. Por enquanto, um merge limpo no texto mas incompatível no sentido pode chegar à main. O que existe no lugar: o agente principal deve, depois dos ajudantes, rodar ele mesmo as verificações e consertar a integração; tarefas com `dependsOn` começam com o trabalho concluído das predecessoras já integrado; cada integração automática é um commit próprio com o botão «Desfazer». Um projeto também pode passar ao modo manual, em que você revisa e aceita cada resultado.

### E as migrações e arquivos compartilhados que «não são de ninguém»?

Não há um bloqueio específico para migrações. Valem os mesmos mecanismos: declare a pasta de migrações no escopo da tarefa que é dona dela, e as tarefas que também a declararem entram na fila atrás. Se a sua própria mudança quebra um teste ou fixture fora do seu escopo (por exemplo uma asserção da «última migração»), o agente deve consertar com a menor edição possível e listá-la no relatório, em vez de parar para perguntar. Perguntas sobre dinheiro, exclusão, publicação, credenciais e qualquer coisa irreversível continuam indo para você.

### Preciso fazer rebase manualmente?

Não. O trabalho concluído é integrado (merge, não rebase) à branch principal automaticamente, em um commit de merge que o «Desfazer» reverte exatamente. Se a sua pasta principal tem edições não salvas, o Gora faz o merge ao lado delas e nunca toca nos arquivos que você está editando; se o trabalho altera justamente esses arquivos, ele espera você salvar. Só projetos no modo manual exigem que você clique em aceitar.

### Os worktrees compartilham portas e bancos de dados?

Arquivos não: cada tarefa tem seu próprio worktree git. O ambiente de execução ainda é compartilhado por enquanto: os agentes em um servidor usam um daemon Docker rootless e publicam portas de teste de uma única faixa (20000-20999 por padrão). Um bloco de portas próprio e um banco de dados descartável por tarefa chegarão em atualizações futuras. Os agentes devem nomear seus projetos compose, definir limites de memória, evitar portas fixas e desligar os contêineres ao terminar. Jobs pesados passam por uma fila compartilhada para não esgotar a memória, os contêineres podem levar o rótulo `gora.task` e são removidos quando a tarefa termina, e um faxineiro para contêineres com mais de 24 horas.

### Em geral, como evitar que os worktrees se atrapalhem?

Um worktree e uma branch por tarefa, escopos separados, ordem automática quando há sobreposição, ajudantes que não rodam git nem instalam pacotes na pasta de outro, uma integração por vez em cada projeto e limites de recursos para os processos dos agentes. O resto é trabalho do agente principal ao dividir as tarefas.

### É verdade que «fila é mais difícil que paralelismo»? Vou passar meio dia resolvendo conflitos?

A fila é de fato a parte difícil, e o Gora cobre o caso comum: a sobreposição de escopos declarados vira ordem. O resultado depende de como o trabalho é dividido; por isso o agente principal deve preferir muitas tarefas pequenas com caminhos separados, usar `dependsOn` só quando uma tarefa realmente lê o resultado da anterior (uma dependente espera a cadeia inteira) e fazer primeiro uma tarefa de contrato compartilhado. Na prática, os conflitos voltam para o agente que os causou, não para você.

### Onde os agentes rodam? Preciso cuidar do servidor?

Em um servidor seu (Linux, Docker). O instalador configura o servidor do Gora, e um script opcional do host prepara um daemon Docker rootless para os agentes, com tetos de memória e CPU e o faxineiro mencionado. Antes de atualizar o servidor, o Gora entra em modo drain: as tarefas em andamento salvam o trabalho em um commit WIP e pausam, nada novo começa, e depois da reinicialização as tarefas continuam sozinhas. O app do celular e o desktop reconectam ao mesmo servidor.

### Os instaladores são assinados? Auto-hospedar é seguro?

Em parte. As atualizações em si são verificadas: cada versão traz um manifesto assinado com Ed25519, o app confere a assinatura com uma chave embutida e depois o sha256 e o tamanho do download, antes de instalar qualquer coisa. Os instaladores ainda não são assinados com certificados da Apple ou do Windows. As builds de macOS da CI têm assinatura ad hoc (sem Apple Developer ID), então o Gatekeeper vai pedir que você confirme a primeira abertura. As builds de Windows não são assinadas e o SmartScreen vai avisar; as atualizações automáticas no Windows vêm desativadas por padrão e não foram testadas em um Windows real. O servidor roda como contêiner: fixe a imagem por digest no instalador e confira o `SHA256SUMS` de uma versão se baixá-la manualmente. A assinatura dos instaladores com certificados Apple e Windows e a assinatura da imagem do servidor chegarão em atualizações futuras.

### Mitos

**«Meio dia some em conflitos.»** Os conflitos são resolvidos pelo agente dono da tarefa, automaticamente, e só depois de o Gora já ter ordenado as tarefas com escopos declarados sobrepostos. Os conflitos lógicos que um merge textual não enxerga serão cobertos pela fila de merge que testa o resultado combinado, prevista para as próximas atualizações; até lá, a resposta é «Desfazer» e uma divisão melhor, não um rebase manual.

**«Multiagente é conversa vazia se não dá para editar um arquivo ao mesmo tempo.»** O Gora nem tenta fazer dois agentes escreverem no mesmo arquivo ao mesmo tempo. Ele os coloca em fila, o que é mais barato e seguro do que mesclar duas edições ao vivo: em paralelo vai o trabalho em arquivos independentes, e os arquivos compartilhados vão um depois do outro.

## Roadmap

| Quando | O quê |
|---|---|
| Depois | APK Android pronto em Releases, após o redesign do cliente móvel |
| Depois | Builds de macOS assinados e notarizados; instalador do Windows assinado |
| Depois | Imagem do servidor publicada a cada tag de release |
| Depois | Fila de merge que testa as mudanças combinadas antes do merge automático |
| Depois | Bloco de portas próprio e banco de dados descartável por tarefa |
| Depois | Imagem do servidor assinada |

Detalhes em [ROADMAP.md](ROADMAP.md).

## Contribuir

Pull requests são bem-vindos. Leia [CONTRIBUTING.md](CONTRIBUTING.md); contribuições externas exigem a assinatura do [CLA](CLA.md). Siga o [Código de Conduta](CODE_OF_CONDUCT.md). Bugs e ideias: [abra uma issue](https://github.com/coytx/gora/issues). Problemas de segurança: [SECURITY.md](SECURITY.md). Agentes de programação: [AGENTS.md](AGENTS.md).

## Licença

- **GNU AGPL-3.0-only** ([LICENSE](LICENSE)): livre para usar, estudar, modificar e compartilhar. Se você distribuir o Gora ou deixar outros usarem uma versão modificada pela rede, ofereça a eles seu código-fonte sob a AGPL.
- **Licença comercial** ([COMMERCIAL.md](COMMERCIAL.md)): para modificações proprietárias, incorporação em um produto fechado ou oferta do Gora como serviço sem compartilhar o código-fonte. Contato: [partners@dopnex.com](mailto:partners@dopnex.com).

Partes do Gora derivam do projeto Apache-2.0 1Code, da 21st.dev; os avisos estão em [NOTICE](NOTICE). Componentes de terceiros mantêm suas próprias licenças. Os nomes e marcas Gora e a marca da serpente pertencem à Coytx & Dopnex. O Gora não é afiliado à Anthropic, OpenAI, Moonshot AI, Cursor nem a qualquer outra empresa cujo produto possa conectar; todos os nomes pertencem aos seus donos.

---

<p align="center"><sub>Feito na Armênia e na Rússia &middot; Coytx &amp; Dopnex &middot; <a href="mailto:partners@dopnex.com">partners@dopnex.com</a></sub></p>
