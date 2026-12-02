# Backend API

NestJS API for EchoForge: signs uploads, queues voice clones and reports their progress.

Documentation:

- [Backend API](https://aja-s-org.github.io/EchoForge/components/backend-api): running it, validation, source layout
- [Using the API](https://aja-s-org.github.io/EchoForge/api/) and the [endpoint reference](https://aja-s-org.github.io/EchoForge/api/reference)
- [Configuration](https://aja-s-org.github.io/EchoForge/api/configuration): every environment variable
- [Job store](https://aja-s-org.github.io/EchoForge/components/job-store): memory, Firestore and DynamoDB stores, emulator/local tests

```bash
npx nx serve backend-api
npx nx test backend-api
```

A Postman collection is in [`postman/`](./postman/).
