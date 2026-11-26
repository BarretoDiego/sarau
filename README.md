# Sarau

App criativo do **SelfStream Hub**: **DJ** (decks, mixer, SYNC, keylock), **Pads** (sampler estilo MPC) e **Estúdio** (DAW), tocando a biblioteca lossless do **Vitrola** e o acervo de sons do seu homelab pela malha Tailscale/Headscale. A etapa 2 traz **Instrumentos** inteligentes (violão com acordes, bateria, teclado) e a área **Fones** (EQ e controle de fones).

- Licença: GNU AGPL-3.0-or-later
- Bundle: `org.selfstream.sarau` · scheme `sarau://`
- Decisão e plano: [`docs/creative/sarau.md`](../../docs/creative/sarau.md) no workspace da suite

## Estrutura

| Pasta | Conteúdo |
|---|---|
| `engine/` | Motor de áudio em Rust (workspace Cargo): `ssa-dsp`, `ssa-stretch`, `ssa-core`, `ssa-media`, `ssa-io`, `ssa-analysis`, `ssa-ffi`, `sarau-cli` |
| `server/` | Servidor do homelab (Acervo): catálogo de sons, área do usuário, cache de análise, pareamento v2. Portas 8560–8562 |
| `app/` | App Expo (iPhone, iPad, Android), com o motor nativo em `app/modules/sarau-engine` |

## Motor: testes

```bash
cd engine
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```

O motor segue as regras de tempo real de `audio-engine.md` §3.2: o caminho de áudio não aloca, não trava e não libera memória. Os testes de `ssa-core` rodam o render inteiro sob `assert_no_alloc`.
