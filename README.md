# EchoForge

Clone a voice from a short recording: upload a few seconds of speech and a script, and get back a WAV in that voice.

[![License](https://img.shields.io/badge/license-ISC-blue.svg)](./LICENSE)
[![Docs](https://img.shields.io/badge/docs-aja--s--org.github.io%2FEchoForge-2BD4B4.svg)](https://aja-s-org.github.io/EchoForge/)
[![Coverage](https://img.shields.io/endpoint?url=https://aja-s-org.github.io/EchoForge/coverage/badge.json)](https://aja-s-org.github.io/EchoForge/contributing/testing)

**Documentation: <https://aja-s-org.github.io/EchoForge/>**

| | |
|---|---|
| [Guide](https://aja-s-org.github.io/EchoForge/guide/overview) | What EchoForge is, quick start, architecture |
| [API](https://aja-s-org.github.io/EchoForge/api/) | Cloning a voice, web sessions, every endpoint, configuration |
| [Components](https://aja-s-org.github.io/EchoForge/components/backend-api) | The API, job store, inference service, web app and packages |
| [Deploy](https://aja-s-org.github.io/EchoForge/deploy/aws/) | AWS: setup, releases, storage, cost, teardown |
| [Performance](https://aja-s-org.github.io/EchoForge/performance/) | Measured clone times and the limits derived from them |
| [Contributing](https://aja-s-org.github.io/EchoForge/contributing/releases) | Testing and live coverage, releases, CI/CD switches, editing the docs |

The docs are built from [`docs/`](./docs).

EchoForge uses [Chatterbox Multilingual V3](https://github.com/resemble-ai/chatterbox) for voice cloning in 22 languages; Japanese isn't offered. It needs no transcript of the reference recording, and the web app includes expressiveness and pacing controls. Chatterbox's code and model weights are MIT-licensed, so commercial use is allowed. Every clone carries Resemble AI's imperceptible Perth watermark, which marks the audio as AI-generated.

The AWS deployment runs the API on Graviton Lambda and CPU clones on Graviton Fargate. Anonymous tabs share five minutes of listen-only clones per IP each UTC day; signed-in accounts get 15 minutes a day, downloadable history and permanent account deletion. See the [API docs](https://aja-s-org.github.io/EchoForge/api/) and [AWS deployment guide](https://aja-s-org.github.io/EchoForge/deploy/aws/).
