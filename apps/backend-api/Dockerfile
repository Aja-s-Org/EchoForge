# 1. Use a lightweight, hardened Node base image. Chatterbox runs in the separate
#    voice-inference service (apps/voice-inference), so no Python is needed here.
FROM docker.io/node:24-alpine

# 2. Set the working directory inside the container
WORKDIR /app

# 3. Copy the package.json that Nx auto-generates during the build
# This specific package.json only contains your production dependencies!
COPY dist/apps/backend-api/package*.json ./

# 4. Install only production dependencies to keep the image lean and secure.
#    @echoforge/storage-utils is a workspace package, never published. Nx's
#    generated lock file links it from ./workspace_modules, but nx release pins
#    the package.json dependency to the release version (e.g. 0.1.0-alpha.1),
#    which makes npm ci look for it on the public registry and fail. Point the
#    dependency at the same file: spec the lock file uses and put the built
#    package there, so npm links it and installs its own dependencies from the
#    lock file.
COPY dist/packages/storage-utils ./workspace_modules/@echoforge/storage-utils
RUN node -e ' \
    const fs = require("fs"); \
    const p = JSON.parse(fs.readFileSync("package.json", "utf8")); \
    p.dependencies["@echoforge/storage-utils"] = "file:./workspace_modules/@echoforge/storage-utils"; \
    fs.writeFileSync("package.json", JSON.stringify(p, null, 2)); \
  ' \
  && npm ci --omit=dev \
  && node -e 'require("@echoforge/storage-utils"); require("@aws-sdk/s3-request-presigner"); require("@aws-sdk/s3-presigned-post")'

# 5. Copy the compiled NestJS application code
COPY dist/apps/backend-api .
# Event validation reads the shared schema used by the Python worker tests.
COPY docs ./docs

# 6. Expose the standard NestJS port
EXPOSE 3000

# 7. Start the API
CMD ["node", "src/main.js"]
