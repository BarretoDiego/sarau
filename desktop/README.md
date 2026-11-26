# Sarau no Mac (Mac Catalyst)

O app Expo de `app/` roda no Mac (Apple Silicon) como app **Mac Catalyst**: mesma UI e mesmo
JS do iPad, motor de áudio Rust linkado nativamente (CoreAudio via cpal), instalado em
`/Applications/Sarau.app`.

## Build e instalação

```sh
desktop/build-mac.sh               # motor + prebuild + pods + xcodebuild Release + instala
SKIP_ENGINE=1 desktop/build-mac.sh # reaproveita as fatias iOS do motor já compiladas
desktop/build-mac.sh --no-install  # só compila (desktop/.build/DerivedData/.../Release-maccatalyst/Sarau.app)
desktop/build-mac.sh --clean       # apaga desktop/.build (DerivedData, ~3-5 GB) antes
```

Pré-requisitos: Xcode 27, CocoaPods, Node + `app/node_modules` (`npm ci`), Rust com
`rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios aarch64-apple-ios-macabi`.
Os hosts da malha vêm de `app/.env.local` (não versionado), embutidos no bundle JS.

Um app anterior em `/Applications/Sarau.app` vai para `~/Applications/Sarau.app.bak-<data>`.
Assinatura ad hoc ("Sign to Run Locally"): não precisa de conta Apple; só roda neste Mac.

O que o script faz, em ordem:

1. `engine/scripts/build-ios.sh` e `engine/scripts/build-mac.sh`: o xcframework do motor
   ganha a fatia `ios-arm64-maccatalyst` (`aarch64-apple-ios-macabi`).
2. `scripts/patch-node-modules.sh`: ajustes de compilação Catalyst em `node_modules`
   (Reanimated importava AppKit/QuickDraw; o scanner VisionKit do expo-camera não existe no
   Catalyst e fica fora, o `launchScanner` lança "indisponível"; expo-secure-store ganha um
   armazenamento em arquivo só no Catalyst, ver Limitações). Nunca instala nem apaga
   `node_modules`: se faltar, o script para e pede `npm ci`.
3. `npx expo prebuild -p ios` e `scripts/enable-catalyst.sh` (`SUPPORTS_MACCATALYST` no
   projeto gerado, `:mac_catalyst_enabled => true` no Podfile). `app/ios/` é gerado e ignorado.
4. `pod install` com `EXPO_USE_PRECOMPILED_MODULES=0` (os módulos Expo pré-compilados não têm
   fatia Catalyst; React Native, dependências e Hermes pré-compilados têm).
5. `scripts/skia-catalyst.sh`: o react-native-skia não publica fatia Catalyst; o script cria
   uma a partir da fatia iOS arm64, retaggeando os objetos (`retag-catalyst.py`, plataforma
   iOS → Mac Catalyst no `LC_BUILD_VERSION`).
6. Troca os pré-compilados do RN para Release antes do build (as fases de build
   reextrairiam o tarball no meio do build) e roda `scripts/fix-rn-catalyst-frameworks.sh`: o tarball do RN 0.88.1 traz `React.framework` e
   `ReactNativeDependencies.framework` Catalyst com os symlinks desfeitos ("bundle format is
   ambiguous" no codesign); o script refaz o layout versionado.
7. `scripts/xcodebuild-catalyst.sh`: Release arm64, `IPHONEOS_DEPLOYMENT_TARGET=16.4` em todos
   os pods, assinatura ad hoc sem hardened runtime (a validação de biblioteca recusaria os
   frameworks ad hoc).

`scripts/window-shot.sh saida.png` captura a janela do app e `swift scripts/ui-drive.swift click <x> <y>`
(ou `scroll <linhas>`) clica nela; os dois precisam da tela desbloqueada. Links `sarau://ajustes`,
`sarau://dj`, `sarau://parear` e `sarau://pair?...` navegam sem clicar.

## Por que Catalyst

- **iPad no Mac ("Designed for iPad")**: exige certificado Apple Development válido e perfil
  com o Mac registrado. Os dois certificados deste Mac expiraram e o Xcode não tem conta
  logada; um app iOS com assinatura ad hoc não abre no macOS. Fica viável quando o dono entrar
  com a Apple ID em Xcode → Settings → Accounts (o Xcode recria o certificado).
- **Mac Catalyst**: aceita assinatura ad hoc local, os pré-compilados do RN/Hermes já têm a
  fatia, e o resto se resolve com os passos acima. Escolhido.
- **Tauri + react-native-web**: reescreveria a camada nativa (Skia web, gestos, módulo do
  motor via `invoke`); só se Catalyst fosse impossível.

## Limitações no Mac

- **Tokens de pareamento fora do Keychain**: no Catalyst o SecItem só usa o keychain de
  proteção de dados, que exige o entitlement `keychain-access-groups` (perfil de
  provisionamento); com assinatura ad hoc toda gravação falhava com "A required entitlement is
  not present". O build guarda os valores do expo-secure-store em
  `~/Library/Application Support/org.selfstream.sarau/secure-store.plist` (permissão 0600).
  Quando houver conta Apple no Xcode, assinar com o time e remover o shim
  (`scripts/secure-store-catalyst-shim.swift`).

- **QR de pareamento**: o scanner VisionKit não existe no Catalyst e o Mac mini não tem
  câmera; use "colar o link do convite" na tela Conexões ou abra o link `sarau://pair?...`
  (o app registra o esquema `sarau://`).
- **Microfone/gravação de entrada**: sem dispositivo de entrada padrão no Mac mini; o motor
  abre só a saída. Com um microfone USB, o macOS pede permissão na primeira gravação.
- **Hápticos** (`expo-haptics`): sem efeito no Mac.
- **Gestos só de toque** (o mouse é um dedo só): Código → editor de nós (zoom por pinça;
  no trackpad a pinça funciona), Instrumentos → teclado melódico e bateria (acordes e notas
  simultâneas por vários dedos; com mouse, uma nota por vez), Pads (tocar vários pads juntos),
  DJ → prato/jog (`ui/platter.tsx`) junto com outro controle ao mesmo tempo.
- Janela redimensionável usa o layout de iPad; não há barra de menus própria além da padrão.
- Visuais vistos no Mac (janela 1024×768): o degradê do topo termina numa faixa reta em
  ~370 pt nas telas Ajustes/Conexões/Início; na Biblioteca do DJ a segunda linha de filtros
  (Packs/Sons) fica cortada pela lista.
