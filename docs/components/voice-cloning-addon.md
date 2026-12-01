# Voice cloning addon

`packages/voice-cloning-addon` (`@echoforge/voice-cloning-addon`) is a planned Node.js C++ addon that would run F5-TTS inside the Node process through N-API.

::: warning Placeholder
The addon has a TypeScript interface and build scaffolding, but no native implementation yet. Cloning today runs in the Python [voice inference](./voice-inference) service, which is what the API uses.
:::

## Planned design

1. **C++ core:** voice embedding and synthesis on top of F5-TTS.
2. **N-API bindings:** expose that core to JavaScript.
3. **TypeScript interface:** a typed, Promise-based `VoiceCloner`.

```ts
import { VoiceCloner } from '@echoforge/voice-cloning-addon';

// Not implemented yet:
// const voiceCloner = new VoiceCloner();
// const embedding = await voiceCloner.extractVoiceEmbedding(audioBuffer);
// const audio = await voiceCloner.synthesizeSpeech(embedding, 'Hello world');
```

## Building

`npm install` doesn't compile the native code. To build it you need CMake 3.10 or later, a C++17 compiler (g++ 7 or clang 5), make or ninja, node-gyp, libsndfile and portaudio.

::: code-group

```bash [macOS]
brew install libsndfile portaudio cmake
```

```bash [Ubuntu / Debian]
sudo apt-get install -y libsndfile1-dev portaudio19-dev cmake g++ make
```

:::

On Windows, install libsndfile, portaudio, CMake and the Visual Studio Build Tools.

```bash
cd packages/voice-cloning-addon
./scripts/verify-deps.sh
npm run build:native

npx nx build @echoforge/voice-cloning-addon
npx nx test @echoforge/voice-cloning-addon
```

Platform-specific details and troubleshooting are in [`INSTALL.md`](https://github.com/Aja-s-Org/EchoForge/blob/main/packages/voice-cloning-addon/INSTALL.md).
