# Sarau Server (Acervo)

Servidor de homelab do **Sarau** (`org.selfstream.sarau`, esquema `sarau://`), o app criativo do **SelfStream Hub** que unifica DJ, Pads e DAW. Este componente é o **Acervo**: biblioteca central de sons (samples, loops, kits, instrumentos, presets, IRs), área criativa do usuário (kits, presets e projetos com revisões) e cache de análise da biblioteca do Vitrola. Especificação: `docs/creative/sound-library.md` (API v1, §5).

- Rust (axum + tokio + SQLite `bundled`), um binário só: `sarau-server`.
- Análise de áudio com o mesmo motor dos clientes: `ssa-media` (decodificação) + `ssa-analysis` (BPM/beatgrid, tom, loudness, picos), via feature `analysis` (padrão).
- Pareamento v2, manifesto `/.well-known/suite-service.json` e detecção de MagicDNS pelo kit compartilhado `packages/kit-rs` (`selfstream-kit`).
- Licença **AGPL-3.0-or-later**.

## Papéis e portas

Tudo escuta **só em `127.0.0.1`** e é exposto pela malha (`tailscale serve` ou Caddy). Portas do registro `docs/ports-and-routes.md` (faixa 8560–8562):

| Papel | Porta local | Porta na malha | O que faz | Amigos? |
|---|---:|---:|---|---|
| hub | `4560` | `8560` | API v1 (catálogo, blobs, importação, favoritos, área do usuário, cache Vitrola), manifesto, `/healthz`, Pareamento v2 | Opcional (só packs compartilháveis, leitura) |
| worker | `4561` | `8561` | Pool de análise (jobs na tabela `jobs` do SQLite) + `/v1/worker/status` | Não |
| admin | `4562` | `8562` | Aprovação de pareamento, importação do `inbox/`, estatísticas, jobs com falha | Não |

```bash
sarau-server            # = all: hub + worker + admin num processo (recomendado)
sarau-server hub        # só a API; jobs ficam na fila do SQLite
sarau-server worker     # só o pool de análise + status (outro processo/nó com o mesmo disco)
sarau-server admin      # só o listener admin (importação do inbox, estatísticas)
```

**Por que um processo por padrão:** o SQLite tem um escritor e a fila de jobs vive nele; no mesmo processo o hub acorda o pool na hora (`Notify`) e compartilha o estado do pareamento (claims pendentes ficam em memória). Separar `hub`/`worker` funciona (WAL + polling de 1 s), útil para dar mais CPU à análise. No papel `admin` isolado, a aprovação de pareamento não enxerga os claims do hub: aprove pelo próprio hub em loopback (`http://127.0.0.1:4560/v1/admin/pair/...`).

## Rodar localmente

```bash
cd apps/sarau/server
DEMO_MODE=1 SUITE_DATA_ROOT=/tmp/suite-data cargo run --release
curl -s http://127.0.0.1:4560/.well-known/suite-service.json
curl -s http://127.0.0.1:4561/v1/worker/status      # loopback = admin
```

`DEMO_MODE=1` cria o pack **Sarau Demo Kit** (CC0) com bumbo senoidal, caixa e chimbal de ruído e um loop de clique a 120 BPM, **gerados por código na inicialização** (nenhum sample baixado).

Sem o motor de análise (ex.: enquanto `ssa-analysis` não compila): `cargo run --no-default-features` — o catálogo funciona, jobs terminam como `skipped`.

## Variáveis de ambiente

| Variável | Padrão | Descrição |
|---|---|---|
| `SUITE_DATA_ROOT` | — | Raiz do disco de dados; o app usa `<SUITE_DATA_ROOT>/sarau/` |
| `SARAU_DATA_DIR` | `./data/sarau` | Sobrescreve o diretório de dados inteiro |
| `SARAU_BIND` | `127.0.0.1` | Endereço de escuta (mantenha loopback) |
| `SARAU_PORT_HUB` / `_WORKER` / `_ADMIN` | `4560` / `4561` / `4562` | Portas locais |
| `SARAU_PUBLIC_PORT_HUB` | `8560` | Porta HTTPS na malha usada no QR |
| `SARAU_PUBLIC_URLS` | detectado | URLs HTTPS do QR, separadas por vírgula (sobrepõe a detecção) |
| `SARAU_TAILSCALE_BIN` / `TAILSCALE_BIN` | `tailscale` | CLI usada para ler `tailscale status --json` |
| `SARAU_SERVER_NAME` | `Sarau` | Nome exibido no app e no QR |
| `SARAU_MAX_UPLOAD_MB` | `1024` | Limite por importação/upload de blob |
| `SARAU_MAX_EXTRACT_MB` | `8192` | Limite de bytes descompactados por importação (anti zip-bomb) |
| `SARAU_MAX_ZIP_ENTRIES` | `50000` | Máximo de entradas por zip |
| `SARAU_ANALYSIS_WORKERS` | núcleos/2 | Jobs de análise simultâneos |
| `SARAU_LEASE_TTL_SECS` | `120` | Validade da trava de edição |
| `DEMO_MODE` | `0` | `1` semeia o kit sintético |
| `SARAU_LOG` | `info` | Filtro de log (`tracing`) |

Nenhum host da tailnet é fixo no código: sem `SARAU_PUBLIC_URLS`, o servidor lê `MagicDNSSuffix` (via kit) e `Self.DNSName` de `tailscale status --json` e monta `https://<nó>.<sufixo>:8560` — funciona igual com Tailscale e Headscale.

## Modo Easy (Tailscale)

```bash
scripts/tailscale-serve.sh --dry-run   # mostra os comandos
scripts/tailscale-serve.sh             # aplica (idempotente)
# equivale a:
tailscale serve --bg --https=8560 http://127.0.0.1:4560
tailscale serve --bg --https=8561 http://127.0.0.1:4561
tailscale serve --bg --https=8562 http://127.0.0.1:4562
```

`--hub-only` expõe só o 8560; `--off` remove os mapeamentos. Compartilhe com amigos via Tailscale Sharing + Grants apenas a porta 8560.

## Modo Full Self-Hosted (Headscale + Caddy)

Cliente Tailscale oficial com `--login-server https://<seu-headscale>`; TLS pelo Caddy. Exemplo em `deploy/Caddyfile.example`:

```caddy
sarau.example.org:8560 {
	reverse_proxy 127.0.0.1:4560
}
```

Restrinja 8561/8562 às suas máquinas pelas ACLs HuJSON (grants) do Headscale. Requisições que chegam com `X-Forwarded-For` são tratadas como remotas: rotas admin exigem token de dono.

## Pareamento (Pairing v2)

1. No homelab (loopback, sem proxy): `curl -X POST http://127.0.0.1:4560/v1/admin/pair/secret` → `{secret, uri}`; o `uri` (`sarau://pair?v=2&name=…&pair=…&url=…`) vira QR. Sem tokens no QR.
2. O app faz `POST /v1/pair/claim` e mostra o código de 6 dígitos (HMAC-SHA256; vetor `625877`).
3. Confira e aprove: `GET /v1/admin/pair/pending` → `POST /v1/admin/pair/approve/<requestId>` (corpo opcional `{"role":"friend"}`).
4. O app recebe o token por `GET /v1/pair/claim/<id>` (cabeçalho `X-Pair-Secret`), guarda no Keychain/Keystore e confirma com `…/ack`.
5. Toda a API usa `Authorization: Bearer <token>`. O servidor guarda **só o SHA-256** do token em `devices.json` (0600). Revogar: `DELETE /v1/admin/devices/<deviceId>` — o token passa a receber 401 na hora.

Favoritos, coleções e área do usuário são **por usuário**: aparelhos de dono aprovados sem `user.id` compartilham o usuário `owner` (sincronizam entre si); amigos têm usuário por aparelho e acesso só de leitura aos packs marcados como compartilháveis.

## Rotas (API v1)

Tudo exige `Authorization: Bearer` salvo manifesto, `/healthz` e as rotas públicas de pareamento.

| Método e rota | Descrição |
|---|---|
| `GET /.well-known/suite-service.json` | Manifesto (`app: sarau`, sem segredos) |
| `GET /healthz` | `{"ok":true}` |
| `POST /v1/pair/claim`, `GET /v1/pair/claim/:id`, `POST /v1/pair/claim/:id/ack` | Pareamento v2 (kit) |
| `GET /v1/pair` | Confirma o token: `{name, app, version, deviceId, role, capabilities}` |
| `/v1/admin/pair/{secret,pending,approve/:id,deny/:id}`, `/v1/admin/devices[/:id]` | Admin do pareamento (loopback ou dono) |
| `GET /v1/capabilities` | Mapa `{capacidade: bool}` (ex.: `acervo.stems: false`) |
| `GET /v1/me` | Aparelho, papel, usuário |
| `GET /v1/packs?q=&license=&limit=&cursor=` | Packs com contagem por tipo e tamanho |
| `GET /v1/packs/:id` · `GET /v1/packs/:id/manifest` | Detalhe · lista `{itemId, path, sha256, size, type}` |
| `GET /v1/items?q=&type=&tags=&bpmMin=&bpmMax=&bpmHalfDouble=1&key=&scale=&durMax=&pack=&fav=1&analysis=&sort=name\|bpm\|recent\|duration&limit=&cursor=` | Busca facetada (`durMax` em segundos; `key` aceita `A`, `F#`, `Gb`). `q` entende andamento: `loop 120` (nome ou BPM ±4 %), `120 bpm` e `90-100` (BPM estrito). BPM e tom só aparecem e só casam nos filtros quando confiáveis: loop com confiança de BPM ≥ 0,45, sample ≥ 4 s com ≥ 0,6; tom com confiança ≥ 0,7 em loops e samples ≥ 4 s (`bpmConfidence`/`keyConfidence` vêm sempre). A 1ª página traz `countsByType` (mesma busca e filtros, sem `type`) e, se `q` tinha andamento, `query {text,bpmMin,bpmMax,strict}` |
| `GET /v1/items/:id` | Item (schema §5.2 + `analysis.status`) |
| `GET /v1/items/:id/preview` | MVP: transmite o original com `Range` (`X-Sarau-Preview: original`) |
| `GET /v1/items/:id/peaks` | Picos de 3 bandas + beatgrid do `ssa-analysis` (JSON) |
| `POST /v1/items/:id/reanalyze` | Reenfileira análise (dono) → `202 {jobId}` |
| `GET /v1/instruments` | Instrumentos SFZ com zonas tocáveis: família, `zoneCount`, `totalBytes`, `keyRange`, `velocityLayers`, licença (`docs/instrument-zones.md` §1) |
| `GET /v1/items/:id/instrument` | Zonas resolvidas do SFZ (samples do mesmo pack) + `warnings`; 404 se não é instrumento, 422 se não gera zona. Teste local: `cargo run --example sfz_probe -- arquivo.sfz` |
| `GET /v1/tags?prefix=` | Tags com contagem |
| `GET /v1/changes?since=&limit=` | Feed incremental de itens (`items`, `removed`, `cursor`, `hasMore`) |
| `GET /v1/blobs/:sha256` | Conteúdo imutável; `ETag` = sha256, `If-None-Match` → 304, `Range` → 206/416, streaming |
| `HEAD /v1/blobs/:sha256` | 200 + `Content-Length` se existe, 404 se falta (dedupe antes do upload) |
| `PUT /v1/blobs/:sha256` | Upload endereçado por conteúdo; hash conferido (422 se divergir); 201 novo / 200 já existia |
| `POST /v1/imports` (multipart) | Campos `file` (repetível; áudio, instrumento ou `.zip`), `pack`, `packId`, `license`, `attribution`, `author`, `shareWithFriends`, `tags`, `type` → `202` |
| `GET /v1/imports/:id` | `analyzing`/`ready`, contagem de jobs, itens e erros por arquivo |
| `GET /v1/jobs/:id` | Estado de um job |
| `POST /v1/jobs/stems` | **501** `{capability: "acervo.stems", available: false}` |
| `POST /v1/jobs/analyze-vitrola` | **501** (P1; gancho `VitrolaLibrarySource` no worker) |
| `GET /v1/me/favorites` · `PUT/DELETE /v1/me/favorites/:itemId` | Favoritos (idempotentes) |
| `GET/POST /v1/me/collections` · `GET/PATCH/DELETE /v1/me/collections/:id` | Coleções |
| `PUT/DELETE /v1/me/collections/:id/items/:itemId` | Itens da coleção |
| `GET /v1/me/projects?app=` | Projetos do usuário |
| `PUT /v1/me/projects/:id` | Cria (sem `If-Match`) ou grava revisão com `If-Match: "<rev>"`; sem `If-Match` em existente → 428; revisão velha → **409** com a atual; travado por outro aparelho → **423**; blobs ausentes → 422 `missing_blobs` |
| `GET /v1/me/projects/:id` · `DELETE …` | Revisão atual (`ETag` = rev, `If-None-Match` → 304) · remoção lógica |
| `GET /v1/me/projects/:id/revisions[/:rev]` | Histórico (append-only) |
| `GET /v1/me/projects/:id/manifest` | Blobs referenciados com `present` |
| `POST/DELETE /v1/me/projects/:id/lease[?force=1]` | Trava de edição por aparelho com validade (renovar com POST) |
| `GET/POST /v1/me/items` · `GET/PUT/DELETE /v1/me/items/:id` (+ `revisions`, `manifest`, `lease`) | Kits, programas, presets, samples e instrumentos do usuário, mesmas regras dos projetos |
| `PUT /v1/vitrola-analysis/:songId` | `{fileSha256, analyzerVersion, analysis}`; chave `songId + fileSha256 + analyzerVersion` |
| `GET /v1/vitrola-analysis/:songId?fileSha256=&analyzerVersion=` | Resultado mais recente |
| `POST /v1/vitrola-analysis/batch` | `{ids, fileSha256?: {id: sha}, analyzerVersion?}` → `{results, missing}` |
| `GET /v1/vitrola-analysis?since=&limit=` | Sincronização incremental |
| `GET /v1/worker/status` (4561) | Fila de análise, analisador, workers |
| `POST /v1/admin/inbox/import` (4562) | Importa `inbox/` (zip/pasta = pack; soltos = pack `Inbox`), move para `inbox/_imported/` |
| `GET /v1/admin/stats`, `GET /v1/admin/jobs?status=`, `POST /v1/admin/jobs/retry-failed` (4562) | Operação |

Erros: `{"error": "<código>", "message": "…"}`.

## Dados (`<SUITE_DATA_ROOT>/sarau/`)

```text
sarau/
├── sarau.sqlite (+ -wal/-shm)  # catálogo, tags, jobs, favoritos, coleções, área do usuário, cache Vitrola
├── devices.json                # aparelhos pareados (só hashes SHA-256 dos tokens, 0600)
├── blobs/ab/cdef…              # conteúdo por SHA-256 (originais importados, mídia do usuário, picos)
├── inbox/                      # solte .zip/pastas aqui e chame POST /v1/admin/inbox/import
└── tmp/                        # uploads em andamento (gravação temp + rename atômico)
```

Importação de zip: os nomes de **todas** as entradas são validados antes de qualquer gravação; caminho absoluto, `..`, `\` ou symlink rejeitam o arquivo inteiro (`400 unsafe_archive_path`). A extração respeita limite de entradas e de bytes **reais** descompactados.

## Backup

Copie `<SUITE_DATA_ROOT>/sarau/` com o serviço parado, ou a quente com `sqlite3 sarau.sqlite ".backup sarau.bak"` + `blobs/` + `devices.json`. `blobs/` **precisa** de backup (guarda os originais importados e a mídia dos projetos); `tmp/` e `inbox/_imported/` podem ficar de fora.

## Deploy

- `deploy/sarau-server.service` (systemd, `DynamicUser`, `ProtectSystem=strict`)
- `deploy/org.selfstream.sarau.server.plist` (launchd)
- `Dockerfile` (multi-stage, usuário não-root; build a partir da raiz do checkout `suite`): `docker build -f apps/sarau/server/Dockerfile .`
- `.github/workflows/server.yml` (cópia em `ci/server.yml`): fmt, clippy e testes com e sem `analysis`.

## Testes

```bash
cargo test                          # com análise (BPM de um loop sintético a 120)
cargo test --no-default-features    # sem o motor
cargo clippy --all-targets -- -D warnings && cargo fmt --check
```

## Limitações do MVP

- Prévia em Opus, conversão SFZ/SF2/DecentSampler → `.ssinst` e similaridade: P2 (o preview transmite o original; instrumentos são só armazenados com aviso).
- Stems (P2) e análise da biblioteca inteira do Vitrola no servidor (P1): 501 com flag de capacidade.
- Upload de blob retomável (`Content-Range`) e upload em partes do Baú Drive ainda não; o envio é inteiro.
- Coleta de lixo de blobs não referenciados ainda não roda.
