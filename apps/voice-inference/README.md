# voice-inference

Python F5-TTS service and the Cloud Run job that runs one voice clone per execution.

Documentation: [Voice inference](https://aja-s-org.github.io/EchoForge/components/voice-inference): HTTP API, the Cloud Run job, model files, configuration, upgrading F5-TTS.

```bash
npx nx run voice-inference:test-python
npx nx run voice-inference:docker-build -c gcp
```

The F5-TTS checkpoint is licensed CC-BY-NC-4.0 (non-commercial); Vocos and Whisper are MIT.
