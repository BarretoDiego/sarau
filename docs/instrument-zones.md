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
  "license": "CC0-1.0", "attribution": "…" | null
} ] }
```

`family` ∈ `keys | strings | bass | drums | winds | mallets | orchestral | other`. A família vem de regras sobre nome do pack, nome do item e tags, e o servidor é a única fonte dela.

### `GET /v1/items/{id}/instrument`
Zonas resolvidas do SFZ (`<control> default_path`, `<global>`, `<master>`, `<group>`, `<region>`; opcodes `sample`, `lokey`, `hikey`, `key`, `pitch_keycenter`, `lovel`, `hivel`, `tune`, `transpose`, `volume`, `seq_position`/`seq_length` são aceitos; o resto é ignorado e listado em `warnings`). Nomes de nota (`c4`) e números são aceitos; `c4 = 60`.

```json
{ "itemId": "…", "name": "Piano", "family": "keys", "packId": "…",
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
- **Vozes melódicas:** para cada nota 36–83, usa a zona que cobre a nota com a maior `hivel` que contenha a velocidade 100. Se nenhuma zona cobre a nota, usa a de `rootKey` mais próxima. `pitch_semitones = nota − rootKey + tuneCents/100`, `gain = gainDb`.
- **Bateria:** as 8 peças do app são, na ordem dos pads (128 + índice), `kick, snare, closedHat, openHat, floorTom, rackTom, clap, crash`. Cada uma usa a zona cujo `piece` corresponde. Sem `piece`, vale o mapa GM `36, 38, 42, 46, 41|43, 45|48|50, 39|37, 49|57`. Peça sem zona mantém o som sintetizado.
- **Loops:** com `loopMode` `loop_continuous` ou `loop_sustain` e pontos válidos, a voz repete `[loopStart, loopEnd)` enquanto a nota está pressionada. No `loop_sustain`, ao soltar a nota ela segue até o fim do sample com o release.
- **Round-robin:** zonas iguais em tecla e velocidade com `seqLength > 1` ou faixas `rand` diferentes se alternam a cada disparo, de forma determinística e em ciclo.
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
- **Baixar só o necessário:** antes de baixar, o app escolhe as zonas que o motor vai usar e só baixa essas.
  - Melódicos: por nota de 36 a 83, a zona da regra de velocidade 100, mais as variações de round-robin dessa zona.
  - Bateria: por peça, até 2 camadas de velocidade (média e forte) com as variações de round-robin.

  Assim o piano cai de 76 MB para cerca de 15 MB e a bateria de 139 MB para poucos MB. `library/instrument-cache.ts` baixa os blobs das zonas para o cache (pelo `downloadToCache` do módulo nativo, com o header Bearer), com progresso e cancelamento, e devolve os caminhos locais.
- Instrumentos: o seletor de **Som** de cada instrumento lista "Sarau (sintetizado)" e os instrumentos do Acervo da família compatível:
  - **Teclas:** keys, mallets, winds, orchestral, other.
  - **Cordas:** strings e bass.
  - **Bateria:** drums.

  Cada opção mostra tamanho, licença e atribuição, estado (baixando, pronto, erro) e prévia.
- O mesmo `LibraryPanel` serve DJ, Pads, Estúdio e a troca de peça da Bateria, com abas por fonte: Vitrola, Acervo e Neste aparelho.
