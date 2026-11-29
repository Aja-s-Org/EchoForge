# 1. Use a lightweight, hardened Node base image. F5-TTS runs in the separate
#    voice-inference service (apps/voice-inference), so no Python is needed here.
FROM docker.io/node:24-alpine

# 2. Set the working directory inside the container
WORKDIR /app

# 3. Copy the package.json that Nx auto-generates during the build
# This specific package.json only contains your production dependencies!
COPY dist/apps/backend-api/package*.json ./

# 4. Install only production dependencies to keep the image lean and secure
RUN npm ci --omit=dev

# 5. Copy the compiled NestJS application code
COPY dist/packages/storage-utils ./node_modules/@echoforge/storage-utils
COPY dist/apps/backend-api .
# Event validation reads the shared schema used by the Python worker tests.
COPY docs ./docs

# 6. Expose the standard NestJS port
EXPOSE 3000

# 7. Start the API
CMD ["node", "src/main.js"]
