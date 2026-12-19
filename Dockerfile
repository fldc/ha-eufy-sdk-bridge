# ha-eufy-sdk-bridge: the SDK + the bridge daemon + go2rtc, in one image.
#
# go2rtc is a single static binary that does every media protocol we would otherwise hand-write
# (RTSP/WebRTC/MSE/HLS); bundling it means the user still installs exactly one thing.
#
# This fork needs the archive facade, not yet in the registry package. Compile the exact
# reviewed source separately so no build tools end up in the running bridge.
FROM node:24-alpine AS archive-sdk
WORKDIR /sdk
ADD --checksum=sha256:8332ac1533c124759d1efa12102ee91959838f0a7ced5b4a5996ee30cecc6912 https://codeload.github.com/fldc/eufy-sdk/tar.gz/32cfdb0b46d9db7a95eac4793677a9a3fa1455be /sdk.tar.gz
RUN tar xzf /sdk.tar.gz --strip-components=1 && npm ci --ignore-scripts --no-audit --no-fund \
 && npm run build

FROM node:24-alpine
RUN apk add --no-cache ffmpeg curl
WORKDIR /app

# go2rtc — pin the version so an image rebuild cannot change media behaviour. Select the binary by
# TARGETARCH (Docker BuildKit sets it) so the image builds on arm64 (Raspberry Pi / HA OS) too, not
# just amd64 — the bug the first bridge had.
ARG GO2RTC_VERSION=1.9.9
ARG TARGETARCH
RUN case "${TARGETARCH:-amd64}" in \
      amd64) g2="go2rtc_linux_amd64" ;; \
      arm64) g2="go2rtc_linux_arm64" ;; \
      arm) g2="go2rtc_linux_arm" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" && exit 1 ;; \
    esac \
 && curl -fsSL -o /usr/local/bin/go2rtc \
      "https://github.com/AlexxIT/go2rtc/releases/download/v${GO2RTC_VERSION}/${g2}" \
 && chmod +x /usr/local/bin/go2rtc

# The fork is based on the exact 0.6.0 package in the lockfile. Only its dist changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=archive-sdk /sdk/dist ./node_modules/@mega-yfue/eufy-sdk/dist
RUN node --input-type=module -e 'import { EufyMega } from "@mega-yfue/eufy-sdk"; if (!EufyMega.prototype.readStationRecordPage) process.exit(1)'

COPY server.mjs streams.mjs go2rtc-config.mjs ./
COPY src ./src
COPY bin ./bin
RUN chmod +x bin/start.sh && ln -sf /app/bin/start.sh /usr/local/bin/eufy-sdk-bridge

ENV BRIDGE_APP_DIR=/app BRIDGE_PORT=3000 BRIDGE_HOST=0.0.0.0 \
    GO2RTC_CONFIG=/app/data/go2rtc.yaml EUFY_SESSION=/app/data/.eufy-session.json
RUN mkdir -p /app/data
EXPOSE 3000 1984 8554 8555/udp

CMD [ "eufy-sdk-bridge" ]
