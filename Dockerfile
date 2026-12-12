# Rail Media backend — container image.
# node + ffmpeg (the transcode/render pipeline shells out to ffmpeg/ffprobe).
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# install deps first (better layer caching). better-sqlite3 needs a toolchain to
# build its native addon; install build tools, then remove them to keep the image small.
COPY package.json package-lock.json* ./
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && npm ci --omit=dev \
 && apt-get purge -y python3 make g++ && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

COPY . .

ENV PORT=4000
ENV RAIL_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 4000

CMD ["node", "src/server.js"]
