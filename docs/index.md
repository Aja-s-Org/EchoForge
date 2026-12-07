---
layout: home

hero:
  name: EchoForge
  text: Clone a voice from a short recording
  tagline: Upload a few seconds of speech and a script, and get back a WAV in that voice.
  image:
    src: /logo.svg
    alt: EchoForge
  actions:
    - theme: brand
      text: Get started
      link: /guide/overview
    - theme: alt
      text: API reference
      link: /api/
    - theme: alt
      text: GitHub
      link: https://github.com/Aja-s-Org/EchoForge

features:
  - title: Chatterbox voices
    details: Create speech in 22 languages without transcribing the reference, with expressiveness and pacing controls. Japanese is not offered.
    link: /guide/overview
    linkText: Explore the voice model
  - title: Background jobs
    details: The API queues each clone and returns at once. Poll for one progress value from 0 to 100, even for long scripts that run in parts.
    link: /api/clone-a-voice
    linkText: Clone a voice
  - title: Direct uploads
    details: Samples up to 50 MB go straight to cloud storage on a signed URL. The API never handles the audio.
    link: /deploy/aws/storage
    linkText: Storage and uploads
  - title: Scales to zero
    details: Every clone is its own ECS task, so nothing runs between clones.
    link: /guide/architecture
    linkText: Architecture
  - title: Safe in the browser
    details: Each tab gets a short-lived token and sees only its own jobs. No API key on the page.
    link: /api/web-sessions
    linkText: Web sessions
---
