# EchoForge

Node.js and C++ Demo of a Voice Cloning App

[![License](https://img.shields.io/badge/license-ISC-blue.svg)](./LICENSE)

## 🎤 Voice cloning API

The primary flow uses presigned cloud-storage URLs so samples up to 50 MB never
pass through the API: request an upload URL, upload directly with the returned
headers, queue with `/api/voice/clone`, then poll for a presigned download URL.
See [Voice Cloning API](./apps/backend-api/VOICE_CLONING_API.md) and the
[backend API README](./apps/backend-api/README.md). A Postman collection with
the happy path and negative cases is in
[`apps/backend-api/postman/`](./apps/backend-api/postman/).

`POST /api/voice/clone-with-upload` remains a 10 MB convenience path.

## 📊 Testing

Comprehensive test suite with coverage reporting. View coverage in pull request comments or run locally:

```bash
npm test
open coverage/apps/backend-api/index.html
```

- [Test Coverage Details →](./TEST_COVERAGE.md)
- [Testing Quick Start →](./TESTING_QUICK_START.md)
