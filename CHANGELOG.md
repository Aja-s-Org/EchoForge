## 0.1.0-alpha.49 (2026-12-11)

### 🩹 Fixes

- **deps:** upgrade NestJS to 12 and run the backend as ES modules ([#201](https://github.com/Aja-s-Org/EchoForge/issues/201))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.48 (2026-12-11)

### 🩹 Fixes

- **enhance:** route to the GPU when a recording is over the CPU limit ([1ac1035](https://github.com/Aja-s-Org/EchoForge/commit/1ac1035))
- **web:** label enhancement jobs by mode on the job pages ([4e8085e](https://github.com/Aja-s-Org/EchoForge/commit/4e8085e))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.47 (2026-12-09)

### 🚀 Features

- **enhance:** route heavy enhancement modes to the GPU ([#186](https://github.com/Aja-s-Org/EchoForge/issues/186))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.46 (2026-12-09)

### 🚀 Features

- **web:** suggest sample cleanup only for noisy samples ([#175](https://github.com/Aja-s-Org/EchoForge/issues/175), [#189](https://github.com/Aja-s-Org/EchoForge/issues/189))

### 🩹 Fixes

- **web:** recommend sample cleanup instead of ticking it ([2981ebf](https://github.com/Aja-s-Org/EchoForge/commit/2981ebf))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.45 (2026-12-09)

### 🔥 Performance

- **clone:** evaluate sample cleanup quality on public data ([#175](https://github.com/Aja-s-Org/EchoForge/issues/175))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.44 (2026-12-09)

### 🚀 Features

- **enhance:** add Resemble Enhance restore mode ([dd95846](https://github.com/Aja-s-Org/EchoForge/commit/dd95846))

### 🔥 Performance

- **enhance:** allow for Graviton in the restore estimate ([#169](https://github.com/Aja-s-Org/EchoForge/issues/169))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.43 (2026-12-09)

### 🚀 Features

- **enhance:** harden MossFormer2 strong denoise ([add4b90](https://github.com/Aja-s-Org/EchoForge/commit/add4b90))
- **voice:** add MossFormer2 strong denoise mode ([#168](https://github.com/Aja-s-Org/EchoForge/issues/168))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.42 (2026-12-09)

### 🚀 Features

- **enhance:** remove background music with Mel-Band RoFormer ([#169](https://github.com/Aja-s-Org/EchoForge/pull/169))

### 🩹 Fixes

- **voice:** keep enhancement-only models out of clone jobs ([#169](https://github.com/Aja-s-Org/EchoForge/issues/169))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.41 (2026-12-09)

### 🔥 Performance

- **clone:** set the sample cleanup estimate from the AWS benchmark ([9079bd8](https://github.com/Aja-s-Org/EchoForge/commit/9079bd8))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.40 (2026-12-08)

### 🚀 Features

- **infra:** send Cognito emails through the SES identity behind cognito_ses_email ([#147](https://github.com/Aja-s-Org/EchoForge/issues/147))

### 🔥 Performance

- **enhance:** set enhancement defaults from the AWS benchmark ([#167](https://github.com/Aja-s-Org/EchoForge/issues/167))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.39 (2026-12-08)

### 🚀 Features

- add optional clone sample cleanup ([27ba297](https://github.com/Aja-s-Org/EchoForge/commit/27ba297))

### 🩹 Fixes

- process actual sample duration for cleanup ([2900c1c](https://github.com/Aja-s-Org/EchoForge/commit/2900c1c))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.38 (2026-12-08)

### 🚀 Features

- **api:** add voice enhancement jobs with per-second credits ([#162](https://github.com/Aja-s-Org/EchoForge/issues/162))
- **credits:** price denoise enhancement at 0.25 credit seconds per second ([68dcc08](https://github.com/Aja-s-Org/EchoForge/commit/68dcc08))
- **voice-inference:** denoise recordings with DeepFilterNet3 ([#162](https://github.com/Aja-s-Org/EchoForge/issues/162))
- **web:** add an Enhance tab ([#162](https://github.com/Aja-s-Org/EchoForge/issues/162))

### 🩹 Fixes

- reword the too-long recording message ([8f04929](https://github.com/Aja-s-Org/EchoForge/commit/8f04929))
- **api:** fresh original-recording links and enhancement-aware job wording ([9d12859](https://github.com/Aja-s-Org/EchoForge/commit/9d12859))
- **api:** cap an enhancement's charge at its quote ([e35a9fc](https://github.com/Aja-s-Org/EchoForge/commit/e35a9fc))
- **infra:** give the CPU worker VOICE_SAMPLE_MAX_BYTES ([5cad5d1](https://github.com/Aja-s-Org/EchoForge/commit/5cad5d1))
- **scripts:** leave COPY --from and mounts from other stages out of image inputs ([f786d17](https://github.com/Aja-s-Org/EchoForge/commit/f786d17))
- **voice-inference:** load DeepFilterNet without git and bound enhancement memory ([977dacc](https://github.com/Aja-s-Org/EchoForge/commit/977dacc))
- **web:** fresh "before" links, upload limits and enhancement wording ([6b64e66](https://github.com/Aja-s-Org/EchoForge/commit/6b64e66))
- **web:** read MP3 length from frame headers instead of decoding ([48fbd4e](https://github.com/Aja-s-Org/EchoForge/commit/48fbd4e))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.37 (2026-12-07)

### 🩹 Fixes

- **api:** use a named wildcard for the admin middleware route ([#157](https://github.com/Aja-s-Org/EchoForge/pull/157))
- **infra:** estimate aws cpu clones at chatterbox's measured rate ([#158](https://github.com/Aja-s-Org/EchoForge/pull/158))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.36 (2026-12-07)

### 🩹 Fixes

- **api:** keep aws errors and request context out of error responses ([#155](https://github.com/Aja-s-Org/EchoForge/pull/155))
- **infra:** let the api run condition checks and batch reads on the jobs table ([#155](https://github.com/Aja-s-Org/EchoForge/pull/155), [#117](https://github.com/Aja-s-Org/EchoForge/issues/117))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.35 (2026-12-07)

### 🚀 Features

- **api:** accept expressiveness and pacing on clones ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))
- **voice-inference:** replace F5-TTS with Chatterbox Multilingual V3 ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))
- **web:** add expressiveness and pacing sliders to the clone form ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))

### 🩹 Fixes

- **api:** drop the Whisper allowance from clone time estimates ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))
- **ci:** stage the models prefix named in models.json ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))
- **ci:** restage a models prefix whose marker is for another models.json ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))
- **infra:** let workers read every staged models prefix ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))
- **voice-inference:** keep pieces cut between words from ending the sentence ([#121](https://github.com/Aja-s-Org/EchoForge/pull/121))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.34 (2026-12-07)

### 🩹 Fixes

- **ci:** keep the gpu worker's digest out of the cpu worker's merge ([#146](https://github.com/Aja-s-Org/EchoForge/pull/146))

### 🔥 Performance

- **ci:** build the arm64 worker on a native arm64 runner ([#146](https://github.com/Aja-s-Org/EchoForge/pull/146), [#143](https://github.com/Aja-s-Org/EchoForge/issues/143), [#145](https://github.com/Aja-s-Org/EchoForge/issues/145))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.33 (2026-12-07)

### 🩹 Fixes

- **ci:** post the major-update dependabot comment with the workflow token ([#149](https://github.com/Aja-s-Org/EchoForge/issues/149))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.32 (2026-12-07)

### 🚀 Features

- **api:** claim the clone-finished email on the job in both stores ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **api:** email signed-in users when a long clone finishes ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **api:** add the long-clone email setting to the profile route ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **infra:** add the ses sender, cognito setting and stream filter for clone emails ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **web:** add the long-clone email toggle and history deep link ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))

### 🩹 Fixes

- **api:** keep cleaning up failed jobs when a clone email needs a retry ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **api:** send clone emails at most once and retry only transient errors ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **api:** email only addresses that cognito marks verified ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **api:** stop retrying a clone email when its claim can't be released ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **infra:** keep the lambda environment readable in terraform plans ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))
- **web:** forget the remembered history link on logout ([#120](https://github.com/Aja-s-Org/EchoForge/pull/120))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.31 (2026-12-07)

### 🚀 Features

- **web:** account menu with a capitalised name and a dropdown ([#141](https://github.com/Aja-s-Org/EchoForge/pull/141))

### 🩹 Fixes

- **deploy:** only add the release tag when it isn't already in ecr ([#143](https://github.com/Aja-s-Org/EchoForge/pull/143))
- **deploy:** emit image tags without blank lines and fail on real ecr errors ([#143](https://github.com/Aja-s-Org/EchoForge/pull/143))
- **web:** keep the account menu closed on a second click in safari ([#141](https://github.com/Aja-s-Org/EchoForge/pull/141))
- **web:** focus log in after logging out and drop the unreachable leaving state ([#141](https://github.com/Aja-s-Org/EchoForge/pull/141))
- **web:** ignore blank names, close the account menu on route changes, title the full name ([#141](https://github.com/Aja-s-Org/EchoForge/pull/141))

### 🔥 Performance

- **aws:** give the GPU worker its own image tag and keep inputs-* images ([#143](https://github.com/Aja-s-Org/EchoForge/pull/143))
- **ci:** compute a content hash for each release image ([#143](https://github.com/Aja-s-Org/EchoForge/pull/143))
- **ci:** skip rebuilding release images whose inputs haven't changed ([#143](https://github.com/Aja-s-Org/EchoForge/pull/143))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.30 (2026-12-06)

### 🚀 Features

- **api:** require a versioned voice-consent attestation on web clones ([#119](https://github.com/Aja-s-Org/EchoForge/pull/119))
- **web:** voice-consent checkbox on the clone form, hidden from admins ([#119](https://github.com/Aja-s-Org/EchoForge/pull/119))

### 🩹 Fixes

- **api:** classify malformed voice consent and record exemptions ([#119](https://github.com/Aja-s-Org/EchoForge/pull/119))
- **web:** handle missing consent, untick on new recording, label exemptions ([#119](https://github.com/Aja-s-Org/EchoForge/pull/119))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.29 (2026-12-06)

### 🚀 Features

- simpler clone progress, fail fast and clean up failed parts ([#132](https://github.com/Aja-s-Org/EchoForge/pull/132), [#139](https://github.com/Aja-s-Org/EchoForge/pull/139))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.28 (2026-12-06)

### 🚀 Features

- admin role, unlimited credits and admin tools ([#117](https://github.com/Aja-s-Org/EchoForge/pull/117), [#138](https://github.com/Aja-s-Org/EchoForge/pull/138))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.27 (2026-12-06)

### 🚀 Features

- settings page with name, email, theme and permanent account deletion ([#116](https://github.com/Aja-s-Org/EchoForge/pull/116), [#134](https://github.com/Aja-s-Org/EchoForge/pull/134), [#115](https://github.com/Aja-s-Org/EchoForge/issues/115), [#0](https://github.com/Aja-s-Org/EchoForge/issues/0), [#096](https://github.com/Aja-s-Org/EchoForge/issues/096), [#865](https://github.com/Aja-s-Org/EchoForge/issues/865))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.26 (2026-12-06)

### 🚀 Features

- credits, 15 free minutes a day and listen-only anonymous clones ([#115](https://github.com/Aja-s-Org/EchoForge/pull/115), [#136](https://github.com/Aja-s-Org/EchoForge/pull/136))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.25 (2026-12-06)

### 🚀 Features

- clone history for signed-in users ([#118](https://github.com/Aja-s-Org/EchoForge/pull/118), [#130](https://github.com/Aja-s-Org/EchoForge/pull/130))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.24 (2026-12-06)

### 🔥 Performance

- **aws:** run the API Lambda on Graviton ([#135](https://github.com/Aja-s-Org/EchoForge/pull/135))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.23 (2026-12-06)

### 🩹 Fixes

- **release:** count perf commits as a patch release ([#133](https://github.com/Aja-s-Org/EchoForge/pull/133), [#131](https://github.com/Aja-s-Org/EchoForge/issues/131))

### 🔥 Performance

- **aws:** run CPU clones on Graviton with a measured time model ([#104](https://github.com/Aja-s-Org/EchoForge/issues/104), [#112](https://github.com/Aja-s-Org/EchoForge/issues/112))

### ❤️ Thank You

- Aja
- Aja Sharma

## 0.1.0-alpha.22 (2026-12-06)

### 🩹 Fixes

- **api:** remove the unused in-process cleanup service ([75ea916](https://github.com/Aja-s-Org/EchoForge/commit/75ea916))

### 🔥 Performance

- **aws:** run Fargate CPU clones on Graviton to benchmark them ([#112](https://github.com/Aja-s-Org/EchoForge/pull/112))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.21 (2026-12-06)

### 🚀 Features

- **aws:** add a Cognito user pool for accounts ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))
- **aws:** shorten account token lifetimes to 15 minutes and 3 days ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))
- **backend-api:** add Cognito accounts and an ID token guard ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))
- **web:** add sign up, confirm, log in and forgot password pages ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))

### 🩹 Fixes

- **aws:** drop the expiry claim from the Cognito code email ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))
- **backend-api:** make account routes fail closed without a Turnstile secret ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))
- **web:** keep the login in step across tabs ([#114](https://github.com/Aja-s-Org/EchoForge/pull/114))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.20 (2026-12-06)

### 🩹 Fixes

- **aws:** turn off the API's in-process cleanup on Lambda ([a423380](https://github.com/Aja-s-Org/EchoForge/commit/a423380))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.19 (2026-12-06)

### 🩹 Fixes

- **aws:** keep 3 release images per ECR repository instead of 10 ([f5f3799](https://github.com/Aja-s-Org/EchoForge/commit/f5f3799))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.18 (2026-12-06)

### 🩹 Fixes

- **ci:** let the AWS deploy replace indexed task definitions ([f10ac4c](https://github.com/Aja-s-Org/EchoForge/commit/f10ac4c))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.17 (2026-12-04)

### 🩹 Fixes

- **voice-inference:** let the GPU worker publish job events on AWS ([9a18cd6](https://github.com/Aja-s-Org/EchoForge/commit/9a18cd6))

### 🔥 Performance

- **aws:** route GPU clones by the g4dn.xlarge benchmark ([#73](https://github.com/Aja-s-Org/EchoForge/pull/73))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.16 (2026-12-04)

### 🚀 Features

- **aws:** switch GPU clones on to benchmark them ([#73](https://github.com/Aja-s-Org/EchoForge/pull/73), [#101](https://github.com/Aja-s-Org/EchoForge/pull/101), [#99](https://github.com/Aja-s-Org/EchoForge/issues/99))

### 🩹 Fixes

- **release:** cut a release for infrastructure and worker changes ([#101](https://github.com/Aja-s-Org/EchoForge/issues/101))
- **voice-inference:** let every part of a split ECS clone pass the launch gate ([d3c3d98](https://github.com/Aja-s-Org/EchoForge/commit/d3c3d98))

### ❤️ Thank You

- Aja
- Aja Sharma

## 0.1.0-alpha.15 (2026-12-03)

### 🚀 Features

- **aws:** run long clones on ECS GPU with CPU fallback ([#73](https://github.com/Aja-s-Org/EchoForge/pull/73), [#99](https://github.com/Aja-s-Org/EchoForge/pull/99), [#100](https://github.com/Aja-s-Org/EchoForge/issues/100))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.14 (2026-12-03)

### 🩹 Fixes

- **aws:** harden CloudFront web deploy and origin access ([#79](https://github.com/Aja-s-Org/EchoForge/pull/79))
- **aws:** harden CloudFront origin check ([#79](https://github.com/Aja-s-Org/EchoForge/pull/79))
- **aws:** prune assets from release manifests ([#79](https://github.com/Aja-s-Org/EchoForge/pull/79))

### ❤️ Thank You

- Aja

## Unreleased

### ⚠️ Breaking changes

- **aws:** API-key clients can no longer call the Lambda Function URL directly; it now returns 403 unless the request comes through CloudFront. Use `terraform output -raw web_url` as the API base URL (including for Postman), then call `/api/...`.

## 0.1.0-alpha.13 (2026-12-03)

### 🚀 Features

- **web:** send a Cloudflare Turnstile token with new web sessions ([#62](https://github.com/Aja-s-Org/EchoForge/pull/62))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.12 (2026-12-03)

### 🚀 Features

- **aws:** host the web app on S3 and CloudFront ([#79](https://github.com/Aja-s-Org/EchoForge/pull/79))

### 🩹 Fixes

- **aws:** fetch the Turnstile secret again when it was missing at cold start ([ae6b61a](https://github.com/Aja-s-Org/EchoForge/commit/ae6b61a))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.11 (2026-12-03)

### 🩹 Fixes

- **aws:** load the API handler on Node.js 24 and let task definitions be replaced ([415c9bb](https://github.com/Aja-s-Org/EchoForge/commit/415c9bb))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.10 (2026-12-03)

### 🚀 Features

- **ci:** pick the release's cloud with the DEPLOY_TARGET variable ([#82](https://github.com/Aja-s-Org/EchoForge/pull/82))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.9 (2026-12-03)

### 🚀 Features

- **aws:** replace starter with queue-ready foundation ([#72](https://github.com/Aja-s-Org/EchoForge/pull/72))
- **aws:** S3 samples and models buckets, and S3 support in the worker ([#77](https://github.com/Aja-s-Org/EchoForge/pull/77), [#78](https://github.com/Aja-s-Org/EchoForge/issues/78), [#76](https://github.com/Aja-s-Org/EchoForge/issues/76))
- **aws:** SQS job queues, ordered job events and the sweep schedule ([#75](https://github.com/Aja-s-Org/EchoForge/pull/75), [#78](https://github.com/Aja-s-Org/EchoForge/issues/78))
- **aws:** atomic DynamoDB job store for API and worker ([#74](https://github.com/Aja-s-Org/EchoForge/pull/74))
- **aws:** launch ECS clone workers for voice jobs ([#76](https://github.com/Aja-s-Org/EchoForge/pull/76))
- **aws:** release workflow that builds images, stages models and applies Terraform ([#80](https://github.com/Aja-s-Org/EchoForge/pull/80))
- **aws:** run backend-api on Lambda with Secrets Manager ([#78](https://github.com/Aja-s-Org/EchoForge/pull/78))

### 🩹 Fixes

- **aws:** harden deploy role and keep budget email out of repo ([#72](https://github.com/Aja-s-Org/EchoForge/pull/72))
- **aws:** deny deploy-role self-escalation without boundary on role ([#72](https://github.com/Aja-s-Org/EchoForge/pull/72))
- **aws:** address #76 review feedback ([#76](https://github.com/Aja-s-Org/EchoForge/issues/76), [#81](https://github.com/Aja-s-Org/EchoForge/issues/81), [#73](https://github.com/Aja-s-Org/EchoForge/issues/73))
- **aws:** address #78 review feedback ([#78](https://github.com/Aja-s-Org/EchoForge/issues/78))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.8 (2026-12-01)

### 🚀 Features

- **web:** serve the web app from Firebase Hosting ([#59](https://github.com/Aja-s-Org/EchoForge/pull/59), [#66](https://github.com/Aja-s-Org/EchoForge/pull/66))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.7 (2026-12-01)

### 🚀 Features

- **web:** add the browser app for cloning a voice ([#59](https://github.com/Aja-s-Org/EchoForge/pull/59), [#65](https://github.com/Aja-s-Org/EchoForge/pull/65), [#58](https://github.com/Aja-s-Org/EchoForge/issues/58))

### ❤️ Thank You

- Aja Sharma

## 0.1.0-alpha.6 (2026-12-01)

### 🩹 Fixes

- **backend-api:** enforce admin roles with a guard instead of handler args ([ba56fcd](https://github.com/Aja-s-Org/EchoForge/commit/ba56fcd))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.5 (2026-12-01)

### 🩹 Fixes

- **web:** run alpha web sessions without Turnstile, with tighter limits ([#62](https://github.com/Aja-s-Org/EchoForge/issues/62))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.4 (2026-12-01)

### 🚀 Features

- **web:** add per-tab sessions scoped to voice routes ([#58](https://github.com/Aja-s-Org/EchoForge/pull/58))

### 🩹 Fixes

- **web:** close the gaps found in review of web sessions ([#58](https://github.com/Aja-s-Org/EchoForge/pull/58))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.3 (2026-11-30)

### 🚀 Features

- **voice:** add a Vertex AI GPU clone path, off by default ([#52](https://github.com/Aja-s-Org/EchoForge/pull/52))
- **voice:** split long CPU clones across parallel tasks ([#52](https://github.com/Aja-s-Org/EchoForge/pull/52))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.2 (2026-11-30)

### 🩹 Fixes

- **api:** install storage-utils from the image, not the npm registry ([3b27599](https://github.com/Aja-s-Org/EchoForge/commit/3b27599))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.1 (2026-11-30)

### 🚀 Features

- **ci:** deploy every release tag with Cloud Build ([#50](https://github.com/Aja-s-Org/EchoForge/pull/50))
- **ci:** keep Terraform state in GCS ([#50](https://github.com/Aja-s-Org/EchoForge/pull/50))
- **ci:** create the release trigger on the github connection ([#50](https://github.com/Aja-s-Org/EchoForge/pull/50))

### 🩹 Fixes

- **release:** keep peer dependencies in the lock file ([2d021c1](https://github.com/Aja-s-Org/EchoForge/commit/2d021c1))

### ❤️ Thank You

- Aja

## 0.1.0-alpha.0 (2026-11-30)

### 🚀 Features

- add presigned URL util and update storage-utils ([efa5ea5](https://github.com/Aja-s-Org/EchoForge/commit/efa5ea5))
- introduce voice upload controller and storage service ([cbda554](https://github.com/Aja-s-Org/EchoForge/commit/cbda554))
- add NestJS app module and bootstrap ([723c9ab](https://github.com/Aja-s-Org/EchoForge/commit/723c9ab))
- add process endpoint; include stored fileName ([6169e01](https://github.com/Aja-s-Org/EchoForge/commit/6169e01))
- add work-in-progress voice cloning c++ addon ([f285bd1](https://github.com/Aja-s-Org/EchoForge/commit/f285bd1))
- add memory management components ([6b69146](https://github.com/Aja-s-Org/EchoForge/commit/6b69146))
- add voice cloning backend and native addon ([387500c](https://github.com/Aja-s-Org/EchoForge/commit/387500c))
- fail long voice clones clearly and estimate clone time from text length ([#51](https://github.com/Aja-s-Org/EchoForge/pull/51), [#35](https://github.com/Aja-s-Org/EchoForge/issues/35))
- **api:** add presigned sample upload and result download ([#34](https://github.com/Aja-s-Org/EchoForge/issues/34), [#42](https://github.com/Aja-s-Org/EchoForge/issues/42))
- **backend-api:** clone voices through the voice inference service ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **backend-api:** persist voice jobs in a job store ([ce24e6c](https://github.com/Aja-s-Org/EchoForge/commit/ce24e6c))
- **backend-api:** queue voice jobs and apply worker events ([933566a](https://github.com/Aja-s-Org/EchoForge/commit/933566a))
- **ci:** release every merge to main with nx release ([#53](https://github.com/Aja-s-Org/EchoForge/pull/53))
- **gcp:** scale API to zero and remove inference service ([2405e74](https://github.com/Aja-s-Org/EchoForge/commit/2405e74))
- **terraform:** deploy the voice inference service on Cloud Run ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **voice-cloning-addon:** allow overriding the native addon path ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-inference:** add an F5-TTS inference service ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **voice-inference:** stage pinned model files into the models bucket ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **voice-inference:** run one clone per Cloud Run job ([#31](https://github.com/Aja-s-Org/EchoForge/issues/31))

### 🩹 Fixes

- update backend-api Docker CMD to src/main.js ([bc92249](https://github.com/Aja-s-Org/EchoForge/commit/bc92249))
- expose nestjs app to docker ([910d345](https://github.com/Aja-s-Org/EchoForge/commit/910d345))
- for pull request finding ([ea36531](https://github.com/Aja-s-Org/EchoForge/commit/ea36531))
- use vi fake timers for testing presigned url date ([1efbec9](https://github.com/Aja-s-Org/EchoForge/commit/1efbec9))
- change backend name for gcp resources ([5d15700](https://github.com/Aja-s-Org/EchoForge/commit/5d15700))
- remove aws arn from github build yaml ([beea6c9](https://github.com/Aja-s-Org/EchoForge/commit/beea6c9))
- cloud provider env check ([b7beb42](https://github.com/Aja-s-Org/EchoForge/commit/b7beb42))
- imports ([5cf2d32](https://github.com/Aja-s-Org/EchoForge/commit/5cf2d32))
- sanitize filenames for uploads ([e28951f](https://github.com/Aja-s-Org/EchoForge/commit/e28951f))
- **api:** handle signing failures and reject empty samples ([#47](https://github.com/Aja-s-Org/EchoForge/issues/47), [#42](https://github.com/Aja-s-Org/EchoForge/issues/42))
- **backend-api:** fix TypeScript and lint errors in the build ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **backend-api:** return the job ID the database assigns ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **backend-api:** return 400 for the result of an unfinished job ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **backend-api:** generate job IDs the job endpoints accept ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **backend-api:** wait for voice inference as long as the configured timeout ([#38](https://github.com/Aja-s-Org/EchoForge/issues/38))
- **backend-api:** repair lockfile and guard job claims ([6c38f7a](https://github.com/Aja-s-Org/EchoForge/commit/6c38f7a))
- **backend-api:** don't crash when the job store fails in the background ([0aa6228](https://github.com/Aja-s-Org/EchoForge/commit/0aa6228))
- **backend-api:** free released slots and correct job launch payload ([77e5e44](https://github.com/Aja-s-Org/EchoForge/commit/77e5e44))
- **copilot:** backend-api launch files ([af908dd](https://github.com/Aja-s-Org/EchoForge/commit/af908dd))
- **gcp:** address PR #46 review feedback ([#46](https://github.com/Aja-s-Org/EchoForge/issues/46))
- **terraform:** parameterize gcp backend cloud run region ([8333161](https://github.com/Aja-s-Org/EchoForge/commit/8333161))
- **terraform:** use the IAM policy resource for the API's public access ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **terraform:** key voice inference invokers by a fixed name ([edea081](https://github.com/Aja-s-Org/EchoForge/commit/edea081))
- **terraform:** give voice inference 16 GiB of memory ([#36](https://github.com/Aja-s-Org/EchoForge/issues/36))
- **voice-cloning-addon:** store string-literal config values as strings ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** stop ConfigManager::clear() deadlocking ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** detect audio file formats correctly ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** apply model and vocoder paths to the F5-TTS config ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** move engine interfaces into src/types ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** pass native clone arguments in the order the addon reads them ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** keep audio duration when resampling ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** drop unresolvable python-shell dependencies ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-cloning-addon:** fix lint errors and stop linting node_modules ([#10](https://github.com/Aja-s-Org/EchoForge/issues/10))
- **voice-inference:** include f5-tts package data in the built wheel ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **voice-inference:** keep request text out of logs and match threads to the cpu limit ([#20](https://github.com/Aja-s-Org/EchoForge/issues/20))
- **voice-inference:** publish ordered events and let events own job state ([e686cdd](https://github.com/Aja-s-Org/EchoForge/commit/e686cdd))
- **voice-inference:** avoid a second Whisper pass ([a13b922](https://github.com/Aja-s-Org/EchoForge/commit/a13b922))

### ❤️ Thank You

- Aja
- Aja Sharma
