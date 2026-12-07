# voice-inference

Python Chatterbox service and the worker that runs one voice clone per task (an ECS task on AWS).

Documentation: [Voice inference](https://aja-s-org.github.io/EchoForge/components/voice-inference): HTTP API, the worker task, model files, configuration, upgrading Chatterbox.

```bash
npx nx run voice-inference:test-python
```

AWS images are built by the release workflow (#80).

Chatterbox's code and the `ResembleAI/chatterbox` weights are MIT (© 2025 Resemble AI). Every clone carries the Perth watermark, which marks it as AI-generated.
