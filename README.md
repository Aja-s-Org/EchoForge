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
| [Deploy](https://aja-s-org.github.io/EchoForge/deploy/gcp) | Google Cloud: setup, releases, storage, cost, teardown |
| [Performance](https://aja-s-org.github.io/EchoForge/performance/) | Measured clone times and the limits derived from them |
| [Contributing](https://aja-s-org.github.io/EchoForge/contributing/releases) | Testing and live coverage, releases, CI/CD switches, editing the docs |

The docs are built from [`docs/`](./docs).

EchoForge clones voices with [Chatterbox](https://github.com/resemble-ai/chatterbox) (Resemble AI). Its code and model weights are MIT-licensed, so commercial use is allowed. Every clone carries Chatterbox's imperceptible Perth watermark, which marks the audio as AI-generated.
