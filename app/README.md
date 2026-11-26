# Sarau — app para celular e tablet

App criativo do SelfStream Hub (slug `sarau`, bundle `org.selfstream.sarau`, esquema `sarau://`, licença AGPL-3.0-or-later). Um app, vários modos:

| Modo | Estado nesta etapa | Especificação |
| --- | --- | --- |
| **DJ** | Casca completa: 2 decks, pratos, waveforms, mixer, biblioteca | `docs/creative/dj.md` §6 |
| **Pads** | Casca completa: 4×4 × 8 bancos, velocidade por posição, note repeat, tap tempo | `docs/creative/pads.md` §5 |
| **Estúdio** | Esqueleto iPad (timeline, transporte, mixer); no celular, visão compacta | `docs/creative/daw.md` §8 |
| **Instrumentos** | Card "em breve" (etapa 2) | — |
| **Código** | Live coding estilo Strudel + editor de nós sobre a mesma AST (som pelo serviço de demonstração) | `docs/creative/codigo.md` |

Ainda **não há áudio**: a UI fala só com a interface `SarauEngine` (`src/engine/types.ts`). Enquanto o módulo nativo do motor Rust não existe, quem responde é a simulação `DemoEngine`.

## Rodar

Mesma toolchain do Vitrola (Expo SDK 58, React Native 0.88, React 19.3, TypeScript 6). Este diretório é independente (`package.json` próprio) e convive com `../engine` e `../server` no mesmo repositório.

```sh
npm ci
npm run typecheck      # tsc --noEmit
npm test               # node --test (mesmo runner do Vitrola)
npm run demo           # EXPO_PUBLIC_DEMO_MODE=1 expo start
npm run ios            # build de desenvolvimento (Skia, Reanimated e câmera exigem build nativo, não Expo Go)
npm run export:ios     # prova que o bundle JS fecha
```

### Modo demonstração (`EXPO_PUBLIC_DEMO_MODE=1`)

Sem servidor nenhum: biblioteca de faixas com nomes procedurais, BPM/tom plausíveis e capas geradas a partir de uma semente (a mesma `deriveArtworkPalette` do Vitrola). O motor de demonstração avança as posições com um relógio, gera VU e waveforms falsas e mantém hot cues, loops, sync e note repeat como o motor real fará. O pareamento fica desativado e um selo **DEMO** aparece nos modos.

### Flavor pessoal (`EXPO_PUBLIC_APP_FLAVOR=personal`)

Só nesse flavor o app lê `EXPO_PUBLIC_PERSONAL_MESH_HOSTS` (URLs HTTPS separadas por vírgula) para a descoberta na malha. Nenhum host, tailnet, token ou nome pessoal entra no código-fonte ou nos builds de loja. Use um `.env.local` (ignorado pelo git):

```sh
EXPO_PUBLIC_APP_FLAVOR=personal
EXPO_PUBLIC_PERSONAL_MESH_HOSTS=https://homelab.<seu-sufixo-magicdns>
```

## Pareamento e rede

Segue `docs/pairing-protocol.md` e `docs/networking-tailscale-headscale.md`.

- **Primeiro plano:** "Ler QR Code" (câmera) ou colar o link do convite; o app calcula o código de 6 dígitos (HMAC-SHA256, vetor `625877`) e aborta se o do servidor divergir. Depois mostra o código para você aprovar no servidor.
- **Na sua malha:** lista os servidores que respondem `/.well-known/suite-service.json` nas portas canônicas (Vitrola 8475/8470, Sarau 8560) dos hosts conhecidos: servidores já pareados, o host da malha informado no Avançado e, no flavor pessoal, `EXPO_PUBLIC_PERSONAL_MESH_HOSTS`. O celular não tem o CLI do Tailscale, então não lista peers sozinho.
- **Avançado (recolhido):** URL, porta, chave/token (ou usuário e senha do Navidrome, convertidos em token+salt), fingerprint TLS, host da malha e diagnóstico da rota.
- **Dois servidores:**
  - **Vitrola** — aceita exatamente os convites do Vitrola (`vitrola://pair?…&server=…`, `discoteca://parear?…`, `https://…/parear#…`), com o claim em `/api/pair/v1/claims`. A chave devolvida vira o `apiKey` OpenSubsonic em `<origem>/paired`.
  - **Servidor Sarau (Acervo)** — Pairing v2 canônico: `sarau://pair?v=2&name=…&pair=…&url=…[&fp=…]`, claim em `/v1/pair/claim`, polling, token por aparelho e `ack` só depois de gravar o token.
- **Tokens** ficam no `expo-secure-store` (Keychain/Keystore, `WHEN_UNLOCKED_THIS_DEVICE_ONLY`), um por aparelho. "Esquecer" apaga só a cópia local; para revogar, use a lista de aparelhos no servidor.
- **TLS por rota:** qualquer domínio HTTPS válido (`*.ts.net`, domínio do Headscale/MagicDNS ou próprio) usa a validação do sistema. Nenhum sufixo de tailnet está fixo no código. IPs de LAN, `.local`, link-local, ULA e CGNAT `100.64/10` exigem pinagem por `fp`. Este build ainda não tem transporte com pinagem, então essas rotas são **puladas** com uma mensagem clara, e a rota da malha é usada.
- **Sem vazamento de credencial:** URLs OpenSubsonic carregam credencial na query. Para log, use sempre `redactUrl`/`describeRequest`. Os erros do cliente nunca repetem a URL. O Acervo usa `Authorization: Bearer` (nunca na query).

## Links `sarau://`

| Link | Efeito |
| --- | --- |
| `sarau://dj/load?song=<idDoVitrola>[&deck=a\|b]` | "Mixar no Sarau": abre o DJ e carrega a faixa (no deck pedido ou no primeiro parado) |
| `sarau://pads/sample?song=<id>[&bank=A..H][&pad=1..16]` | "Samplear no Sarau": abre os Pads no Chop e atribui o sample |
| `sarau://pair?v=2&…` | Abre o pareamento com o convite preenchido |
| `sarau://dj`, `sarau://pads`, `sarau://estudio`, `sarau://ajustes`, `sarau://parear` | Abre a tela |

Sem Vitrola pareado, `song=` resolve para uma faixa de demonstração estável, para o fluxo poder ser testado.

## Mapa de telas e layouts

- **Início:** seletor de modos (DJ, Pads, Estúdio, Código; Instrumentos "em breve") e o estado das conexões e do motor.
- **DJ:**
  - Celular deitado (principal): waveforms A|B em cima, pratos nas laterais com pitch, EQ e faders no centro, cues, loops e crossfader embaixo.
  - Celular em pé: waveforms empilhadas, pratos lado a lado e um painel por vez (EQ | Cues | Loop | FX).
  - iPad deitado: jogs, waveforms com zoom e visão geral, mixer com curva do crossfader e biblioteca embaixo, com divisória de 3 posições.
  - iPad em pé: os mesmos componentes empilhados.
  - Visual: cada deck usa a paleta da própria capa, e o fundo ambiente mistura as duas conforme o crossfader (`blendPalettes`, com contraste AA garantido). Os pratos são de vinil em Skia (miolo = scratch, borda = jog). As waveforms de 3 bandas (graves, médios e agudos) rolam pela thread de UI via Reanimated, sem re-render a 60 Hz.
- **Pads:**
  - Celular em pé (principal), celular deitado (lado configurável para canhotos) e iPad (estilo MPC, com Q-Links).
  - Pads opacos com a cor do banco: vidro só no chrome. A velocidade vem da posição vertical do toque (embaixo = forte), com curva configurável, ou é fixa (Full Level).
  - Note repeat (1/4 a 1/32, tercinas), tap tempo (botão ou toque longo no BPM), step seq de 16 passos (visual) e biblioteca para atribuir samples. Chop e Mix são placeholders.
- **Estúdio:** no iPad, transporte em vidro, navegador, timeline em Skia com playhead, inspetor e gaveta (Piano roll | Áudio | Mixer | Cadeia). No celular, "Melhor no iPad ou no Mac" e a lista de faixas.
- **Ajustes:**
  - Conexões, tema (sistema, escuro ou claro).
  - Pitch ±8/16/50 % e saída do fone.
  - Velocidade e háptica dos pads.
  - **Fones** (EQ de audição) "em breve".
  - Sobre.
- **Acessibilidade:**
  - Knobs e faders são "ajustáveis" no VoiceOver/TalkBack.
  - Os decks são anunciados com BPM, tom e estado. Cada pad é um botão com rótulo.
  - Alvos de toque ≥ 44 pt.
  - "Reduzir transparência" troca o vidro por superfícies opacas (`GlassSurface` do Vitrola).

## Gravação do master

- **O que grava:** o botão Gravar dos modos grava o master pós-limitador em WAV 24-bit (`recordings/sarau-<modo>-<yyyyMMdd-HHmmss-SSS>.wav` nos documentos do app). O nome tem milissegundos e o motor abre o arquivo com `create_new`: uma gravação nunca sobrescreve outra. A lista fica em Ajustes → Gravações; o arquivo que está sendo gravado aparece como "Gravando…", sem compartilhar nem apagar.
- **Entre modos:** a gravação continua ao trocar de tela (o master é um só), mas nunca fica escondida. Nos modos com botão Gravar (DJ, Pads, Estúdio, Código) o botão fica vermelho com o tempo; nas outras telas (Início, Ajustes, Conexões, Instrumentos) uma faixa fixa no topo mostra modo, tempo e Parar (`src/ui/recording-indicator.tsx`). O ponto vermelho só pulsa sem "Reduzir movimento".
- **Tomada dos Instrumentos:** grava o MIDI e, se nenhuma outra gravação estiver em curso, também o áudio do master. A tomada só para o áudio que ela iniciou (pelo caminho do arquivo) e para MIDI e áudio juntos ao Finalizar, ao trocar de tela, ao perder a saída e no segundo plano. Com outra gravação em curso (um set do DJ, por exemplo), a tomada grava só o MIDI, diz isso na tela e não mexe na outra gravação (`src/modes/instruments/take-audio.ts`).
- **Segundo plano:** não há serviço em primeiro plano no Android e o app silencia o áudio ao sair da tela, então gravar ali só juntaria silêncio. Os módulos nativos (Android `OnActivityEntersBackground`, iOS `OnAppEntersBackground`) mandam `recordStop` com `reason: "background"`; o WAV é finalizado e, quando o app volta, um aviso diz o que foi salvo.
- **Eventos:** `recordStopped`/`recordFailed` são casados pelo `job` (e pelo caminho), então um evento atrasado de uma gravação antiga não mexe na atual. `overruns` (trechos perdidos) e `limitReached` (limite de 4 GiB do WAV) aparecem no alerta "Gravação salva".

## Modo Código

- **Uma árvore, duas vistas:** o código (DSL estilo Strudel em `src/code/dsl.ts`) e os nós editam a mesma AST JSON `{schema:1, root}` do `ssa-pattern` (tipos espelhados em `src/code/ast.ts`, campos e tags idênticos ao serde).
- **Mini-notação:** `src/code/mini.ts` é uma porta da gramática de `ssa-pattern/src/mini.rs`. Os spans saem em bytes UTF-8 e as sementes de `?` são numeradas na ordem de leitura. Os goldens vêm do próprio Rust: `npm run fixtures:mini` cria um projeto Cargo temporário que depende do crate e regrava `src/code/fixtures/mini-golden.json` (casos em `scripts/mini-cases.json`).
- **Impressor:** `src/code/print.ts` espelha `print_code`. Editar nós regenera o código. A volta nós → código → AST é exata, a menos de ids, spans e sementes de `?`, que o código não representa.
- **Sandbox (`src/code/sandbox.ts`):** como funciona.
  - Aspas duplas e crases viram mini-notação.
  - Laços recebem uma guarda de prazo (200 ms) e há um limite de 20 000 nós.
  - Todos os globais ficam sombreados; só `Math`, `Number`, `String`, `Array`, `JSON`… passam.
  - `eval`, `Function`, `constructor`, `globalThis`, `require` e regex literais são recusados.
  - `Function.prototype.constructor` fica desligado enquanto o código roda.
  - O resultado é copiado como JSON.
  - Erros saem com linha e coluna. Os de mini-notação são exatos; os de runtime dependem do stack do motor JS.
  - **Limitação:** roda na thread JS, sem segundo runtime, então uma única operação nativa lenta não é interrompível.
- **Editor de código:** realce, números de linha, sublinhado de erro e chips de autocompletar. "Avaliar" fica no botão: o React Native não informa modificadores de teclado, então ⌘/Ctrl+Enter só funciona onde o runtime os reporta.
- **Editor de nós:** Skia, gesture-handler e reanimated.
  - Pan e pinça no canvas.
  - Nós opacos por categoria, fios em Skia.
  - Arrastar da saída até uma entrada liga; também dá para tocar a saída e depois a entrada. Toque longo desliga.
  - Propriedades em folha (celular) ou painel lateral (iPad).
  - Prévia de 2 ciclos por nó.
- **Layout:** no iPad, código | nós lado a lado; no celular, uma vista por vez.
- **Serviço de padrões (`src/code/pattern-service.ts`):** interface `query/schedule/stop`.
  - O `DemoPatternService` é **só demonstração**: avalia apenas `atom/silence/seq/stack/slowcat/fast/slow` e repassa controles e saída. Qualquer outra transformação é ignorada e o evento fica marcado como aproximado.
  - Agenda com timer e dispara `triggerPad`.
  - A semântica real e o agendamento por frame virão do `ssa-pattern`, via `ssa-ffi`.

## Estrutura

```text
App.tsx                      provedores, navegação em pilha, deep links
src/engine/types.ts          interface SarauEngine (única que a UI conhece)
src/engine/demo-engine.ts    simulação em TS puro (+ testes)
src/engine/native-engine.ts  adaptador para o Expo Module nativo, quando existir
src/engine/mixer-math.ts     curvas do crossfader, sync, ganho de fader (+ testes)
src/library/                 OpenSubsonic (Vitrola), Acervo (servidor Sarau), demo, provider
src/pairing/                 convites, rotas/TLS, código de 6 dígitos, cliente, descoberta, QR, armazenamento
src/modes/dj|pads|studio     telas dos modos
src/code/                    Modo Código: AST, mini-notação, DSL, sandbox, impressor, grafo, serviço, editores
src/modes/code/              tela do Modo Código
scripts/gen-mini-fixtures.mjs goldens do parser a partir do Rust
src/screens/                 início, ajustes, pareamento
src/ui/                      knob, fader, prato, waveform, VU, capa, sheet, mistura de paletas
src/vendor/vitrola/          peças copiadas do Vitrola (tema, vidro, ambiente, paleta, háptica, primitivas)
```

`src/vendor/vitrola/` é uma cópia, com cabeçalho de origem, até a extração para um pacote compartilhado (tarefa coordenada com o Vitrola).

## O que espera o módulo nativo do motor

- **Áudio de verdade:** decodificação FLAC, time-stretch/keylock, mixer, cue no fone, pads com latência baixa.
- **Contrato:** um Expo Module que implementa `SarauEngine` com os mesmos nomes de método.
  - Snapshots chegam pelo evento `onSnapshot` (~60 Hz, sem `peaks`).
  - Os picos de 3 bandas chegam por `onPeaks` + `getPeaks(deck)`, como `ArrayBuffer`s Float32.
  - Detalhes em `src/engine/native-engine.ts`. O módulo vive em `modules/sarau-engine/` (outro time).
  - Sem o módulo, ou com `EXPO_PUBLIC_DEMO_MODE=1`, o app usa o `DemoEngine`.
- **Toque dos pads direto para o motor:** view nativa fina (pads.md §2.4). Hoje o toque passa pelo JS.
- **Pinagem TLS por `fp`** para rotas de LAN/IP (transporte nativo). Até lá, só as rotas da malha e de domínio.
- **Partes ainda sem função:** efeitos, chop, step seq tocando, mixer por pad, gravação, transporte do Estúdio.
