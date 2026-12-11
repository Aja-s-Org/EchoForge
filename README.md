# EchoForge

Clone a voice from a short recording: upload a few seconds of speech and a script, and get back a WAV in that voice. Or enhance a recording: upload it and get back a cleaned-up WAV, with nothing cloned.

[![License](https://img.shields.io/badge/license-ISC-blue.svg)](./LICENSE)
[![Docs](https://img.shields.io/badge/docs-aja--s--org.github.io%2FEchoForge-2BD4B4.svg)](https://aja-s-org.github.io/EchoForge/)
[![Coverage](https://img.shields.io/endpoint?url=https://aja-s-org.github.io/EchoForge/coverage/badge.json)](https://aja-s-org.github.io/EchoForge/contributing/testing)

**Documentation: <https://aja-s-org.github.io/EchoForge/>**

|                                                                             |                                                                                     |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [Guide](https://aja-s-org.github.io/EchoForge/guide/overview)               | What EchoForge is, quick start, architecture                                        |
| [API](https://aja-s-org.github.io/EchoForge/api/)                           | Cloning a voice, enhancing a recording, web sessions, every endpoint, configuration |
| [Components](https://aja-s-org.github.io/EchoForge/components/backend-api)  | The API, job store, inference service, web app and packages                         |
| [Deploy](https://aja-s-org.github.io/EchoForge/deploy/aws/)                 | AWS: setup, releases, storage, cost, teardown                                       |
| [Performance](https://aja-s-org.github.io/EchoForge/performance/)           | Measured clone and enhancement times and the limits derived from them               |
| [Contributing](https://aja-s-org.github.io/EchoForge/contributing/releases) | Testing and live coverage, releases, CI/CD switches, editing the docs               |

The docs are built from [`docs/`](./docs).

EchoForge uses [Chatterbox Multilingual V3](https://github.com/resemble-ai/chatterbox) for voice cloning in 22 languages; Japanese isn't offered. It needs no transcript of the reference recording, and the web app includes expressiveness and pacing controls. Chatterbox's code and model weights are MIT-licensed, so commercial use is allowed. Every clone carries Resemble AI's imperceptible Perth watermark, which marks the audio as AI-generated.

Enhancement is a second kind of job next to clones, with four modes: `denoise` (DeepFilterNet3) removes background noise, `strong_denoise` (MossFormer2_SE_48K) removes heavier noise, `remove_music` (Mel-Band RoFormer) removes background music, and `restore` (Resemble Enhance) regenerates degraded speech. See [Enhance a recording](https://aja-s-org.github.io/EchoForge/api/enhance).

The AWS deployment runs the API on Graviton Lambda, and CPU clones and enhancements on Graviton Fargate. With the optional GPU task enabled, the three heavy enhancement modes (`strong_denoise`, `remove_music`, `restore`) can run on it; `denoise` always runs on the CPU task. Anonymous tabs share five minutes of listen-only audio per IP each UTC day; signed-in accounts get 15 minutes a day, downloadable history and permanent account deletion. See the [API docs](https://aja-s-org.github.io/EchoForge/api/) and [AWS deployment guide](https://aja-s-org.github.io/EchoForge/deploy/aws/).
