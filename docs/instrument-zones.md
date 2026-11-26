# Contrato: instrumentos do Acervo no Sarau

Liga os instrumentos SFZ do Acervo (homelab) aos Instrumentos, Pads e Estúdio do app. Três lados implementam este contrato em paralelo; mudança aqui exige combinar com os três.

## 1. Servidor (`server/`)

### `GET /v1/instruments`
Lista os itens `type = instrument` que viraram zonas tocáveis.

```json
{ "instruments": [ {
  "itemId": "…", "name": "Piano", "packId": "…", "packName": "Meta Open Sound - Piano 1.0.0",
  "family": "keys", "zoneCount": 88, "totalBytes": 123456789,
  "keyRange": [21, 108], "velocityLayers": 2,
  "license": "CC0-1.0", "attribution": "…" | null,
  "fingerprint": "…64 hex…"
} ] }
```

`fingerprint` é opaco: sha256 do SFZ, do fingerprint do pack (itens e última mudança), da família e da versão do resolvedor. Muda sempre que as zonas resolvidas podem mudar; o mesmo valor vem em `GET /v1/items/{id}/instrument`.

`family` ∈ `keys | strings | bass | drums | winds | mallets | orchestral | other`. A família vem de regras sobre nome do pack, nome do item e tags, e o servidor é a única fonte dela.

### `GET /v1/items/{id}/instrument`
Zonas resolvidas do SFZ (`<control> default_path`, `<global>`, `<master>`, `<group>`, `<region>`; opcodes `sample`, `lokey`, `hikey`, `key`, `pitch_keycenter`, `lovel`, `hivel`, `tune`, `transpose`, `volume`, `seq_position`/`seq_length` são aceitos; o resto é ignorado e listado em `warnings`). Nomes de nota (`c4`) e números são aceitos; `c4 = 60`.

```json
{ "itemId": "…", "name": "Piano", "family": "keys", "packId": "…", "fingerprint": "…",
  "zones": [ {
    "itemId": "…", "sha256": "…", "bytes": 1234, "container": "flac",
    "lokey": 36, "hikey": 38, "rootKey": 37, "lovel": 1, "hivel": 127,
    "tuneCents": 0, "gainDb": 0.0,
    "seqPosition": 1, "seqLength": 1, "randLo": 0.0, "randHi": 1.0,
    "loopMode": "no_loop", "loopStart": null, "loopEnd": null,
    "piece": null
  } ],
  "warnings": ["opcode ignorado: ampeg_release"] }
```

- Cada `sample` do SFZ resolve para um item do **mesmo pack** pelo caminho relativo ao arquivo SFZ, normalizado e sem `..` que escape do pack. Sample ausente vira aviso, não erro.
- `404` se o item não existe ou não é instrumento; `422` se o SFZ não gera nenhuma zona.
- **Bateria** (`family = drums`): as notas do SFZ **não** seguem necessariamente o mapa GM (a MuldjordKit usa 48/49 bumbo, 50/51 caixa, 52 chimbal fechado, 53 aberto, 58/59 prato…). Por isso o servidor preenche `piece` em cada zona, que pode ser `kick | snare | closedHat | openHat | floorTom | rackTom | clap | crash | ride | other`. O valor é deduzido do nome do arquivo do sample e do caminho (palavras como kick/bumbo, snare/caixa, hihat+closed, hihat+open, tom+floor/low, tom+rack/high, clap/rim, crash/china, ride), com o mapa GM como reserva. Fora da bateria, `piece = null`.
- **Round-robin:** `seq_position`/`seq_length` e `lorand`/`hirand` vão para `seqPosition`, `seqLength`, `randLo` e `randHi`.
- **Loops:** `loop_mode` (`no_loop | one_shot | loop_continuous | loop_sustain`) e `loop_start`/`loop_end` (em frames do sample) vão para `loopMode`, `loopStart` e `loopEnd`.
- **Filtros de reprodução:** keyswitches fora do padrão, outros canais MIDI e `trigger=release` são descartados, e cada filtro aparece em `warnings`.
- O blob de cada zona baixa por `GET /v1/blobs/{sha256}` com `Authorization: Bearer`.
- **Limites do parser:** SFZ (e cada `#include`) até 4 MB; a expansão inteira (o SFZ mais cada `#include`, contado a cada inclusão) até 16 MB, 400 mil linhas e 1.024 `#include`, com profundidade 8. Ao passar do limite, o resto é ignorado e `warnings` traz "SFZ grande demais (…)".

## 2. Motor (`engine/crates/ssa-ffi`, módulo `app/modules/sarau-engine`)

Os instrumentos ocupam os pads 128–143 (bateria, 8 peças) e 144+ (6 vozes melódicas × 48 notas, MIDI 36–83), como hoje em `instruments.rs`. Um instrumento do Acervo **substitui** a voz sintetizada naquela faixa de pads; `resetInstrumentVoice` volta ao timbre sintetizado.

Comando JSON:
```json
{ "type": "loadInstrumentZones", "voice": "piano|nylon|steel|electric|bass|strings|drums",
  "zones": [ { "path": "/abs/cache/file.flac", "lokey": 36, "hikey": 38, "rootKey": 37,
               "lovel": 1, "hivel": 127, "tuneCents": 0, "gainDb": 0 } ] }
{ "type": "resetInstrumentVoice", "voice": "piano" }
```

- Retorna um id de job; decodifica em segundo plano (mesmo padrão de `loadPadFile`), com cada arquivo decodificado uma vez e compartilhado por `Arc`.
- **Escolha da camada:** entre as zonas candidatas, ganha a que contém a velocidade 100; entre essas (ou, se nenhuma contém 100, entre todas), a de maior `hivel`; no empate, a primeira da lista.
- **Vozes melódicas:** para cada nota 36–83, usa a melhor camada entre as zonas que cobrem a nota. Se nenhuma zona cobre a nota, usa a de `rootKey` mais próxima (no empate de distância, a melhor camada). O deslocamento `nota − rootKey + tuneCents/100` e o ganho `gainDb` ficam **na amostra** de cada alternativa do pad. O pad fica com ganho 1, pitch 0, ataque 1 ms, liberação da voz (piano, aço e elétrica 300 ms; nylon 280; baixo 250; cordas 400) e modo `gate`, ou `oneShot` quando todas as alternativas são `one_shot`.
- **Bateria:** as 8 peças do app são, na ordem dos pads (128 + índice), `kick, snare, closedHat, openHat, floorTom, rackTom, clap, crash`. Cada uma usa a melhor camada (uma só) entre as zonas cujo `piece` corresponde, em qualquer tecla, tocada na raiz. Sem zonas com `piece` para a peça, vale o mapa GM `36, 38, 42, 46, 41|43, 45|48|50, 39|37, 49|57` (primeira nota coberta, só entre zonas sem `piece`). Peça sem zona mantém o som sintetizado. O pad fica com ganho 1, pitch 0, pan/choke do kit sintetizado, ataque 0,2 ms, liberação 40 ms, `oneShot`.
- **Ajuste de Som (`setPadParams` do app):** `setPadParams` substitui os parâmetros do pad, mas não as amostras. Numa voz do Acervo, o app manda **só os deslocamentos do usuário**: `gain` = volume da voz (× volume da peça na bateria), `pitchSemitones` = afinação da peça (0 nos melódicos), e repete modo, ataque e liberação do plano acima quando o usuário não os muda. O sampler soma o pitch do pad ao da amostra e multiplica os ganhos, então a afinação e o `gainDb` da zona valem uma vez só. O app reproduz o plano em `app/src/engine/instrument-params.ts` (`planVoiceZones`); os valores de base estão em `engine/crates/ssa-ffi/tests/fixtures/zone-selection/sampled-params.json`.
- **Loops:** com `loopMode` `loop_continuous` ou `loop_sustain` e pontos válidos, a voz repete `[loopStart, loopEnd)` enquanto a nota está pressionada. No `loop_sustain`, ao soltar a nota ela segue até o fim do sample com o release.
- **Memória:** cada arquivo guarda até 15 s (melódicos) ou 8 s (bateria), com fade de 150 ms no corte. Com loop, guarda pelo menos até `loopEnd` mais o fade, e o fade nunca começa antes de `loopEnd`.
- **Round-robin:** zonas do mesmo slot (tecla, velocidade e peça) se alternam a cada disparo só quando há informação de rotação: alguma com `seqLength > 1` ou faixas `rand` diferentes. A ordem é `seqPosition`, depois `randLo`; o pad guarda no máximo 4. Zonas no mesmo slot sem essa informação: toca só a primeira.
- Eventos em `pollEvents` / `onEngineEvent`: `{type:"instrumentVoiceReady", job, voice, zones}` e `{type:"instrumentVoiceFailed", job, voice, message}`.
- **Tempo real:** nada aloca na thread de áudio. Buffers antigos voltam pela fila de garbage.

### Prévia da biblioteca
O seletor ouve um item antes de escolher, sem tocar nos pads do usuário nem nos decks:
```json
{ "type": "previewPlay", "path": "/abs/cache/file.flac", "startSecs": 0, "maxSecs": 12 }
{ "type": "previewStop" }
```
- Usa uma voz reservada, um pad fora das faixas do usuário e dos instrumentos, logo depois de `REQUIRED_PADS`. Toca no master e no fone, e uma nova prévia corta a anterior.
- Eventos: `{type:"previewStarted"}`, `{type:"previewEnded"}` (fim natural, `previewStop` ou erro, com `message`).

## 3. App (`app/`)

- `library/acervo.ts`: `listInstruments()` e `instrumentZones(itemId)`.
- **Baixar só o necessário:** antes de baixar, o app aplica a mesma escolha do motor (§2) e só baixa essas zonas: a união das alternativas de cada pad.
  - Melódicos: por nota de 36 a 83, a melhor camada (contém 100, depois maior `hivel`; sem zona na nota, a raiz mais próxima), mais o round-robin dela.
  - Bateria: por peça, **uma** camada pela mesma regra, mais o round-robin dela.
  - Round-robin: até 4 alternativas, e só quando há informação de rotação.

  Assim o piano cai de 76 MB para cerca de 15 MB e a bateria de 139 MB para poucos MB. Como o motor recebe só essas zonas, o plano dele sobre o subconjunto é o mesmo. Os casos de `engine/crates/ssa-ffi/tests/fixtures/zone-selection/*.json` (camadas da bateria, round-robin de 8, mesmo slot sem rotação, nenhuma camada com 100) são conferidos pelos testes do Rust (`plan`) e do app (`selectPlayedZones`).
- **Revalidação:** o índice local guarda o `fingerprint` das zonas. Quando o catálogo (salvo ou atualizado) traz outro `fingerprint` para o item, o app busca as zonas de novo antes de usar; sem rede, usa as do índice. Um blob que responde 404 marca as zonas como velhas e o app as busca de novo uma vez antes de falhar.
- **Cancelar:** depois do cancelamento nenhum progresso é reportado; a rejeição espera os downloads em curso terminarem (o que chegou fica no índice). Trocar de opção no mesmo slot não apaga o progresso da opção nova. `library/instrument-cache.ts` baixa os blobs das zonas para o cache (pelo `downloadToCache` do módulo nativo, com o header Bearer), com progresso e cancelamento, e devolve os caminhos locais.
- Instrumentos: o seletor de **Som** de cada instrumento lista "Sarau (sintetizado)" e os instrumentos do Acervo da família compatível:
  - **Teclas:** keys, mallets, winds, orchestral, other.
  - **Cordas:** strings e bass.
  - **Bateria:** drums.

  Cada opção mostra tamanho, licença e atribuição, estado (baixando, pronto, erro) e prévia.
- O mesmo `LibraryPanel` serve DJ, Pads, Estúdio e a troca de peça da Bateria, com abas por fonte: Vitrola, Acervo e Neste aparelho.
