# Minimal Dockerfile for Railway
ARG CACHE_BREAKER=v7-npmci-${RAILWAY_GIT_COMMIT_SHA:-jul10-2026}
FROM node:20-slim

# Use CACHE_BREAKER to invalidate Docker layer cache on each commit
LABEL cache_buster=${CACHE_BREAKER}

RUN apt-get update && apt-get install -y ffmpeg libvips42 python3 build-essential fonts-dejavu-core fontconfig && rm -rf /var/lib/apt/lists/*

# Caption faces. A small, named set of OFL Google Fonts, shipped in the repo with
# their licences and installed here so libass can draw them. Copied BEFORE the
# source so a font change does not bust the npm layer. The app also hands libass
# this directory explicitly (`fontsdir`), so a face resolves even if the
# fontconfig cache is cold.
COPY public/assets/fonts/ /usr/share/fonts/truetype/empirelaunch/
RUN fc-cache -f

WORKDIR /app
COPY package*.json ./
RUN npm ci 2>&1 || npm install --legacy-peer-deps 2>&1
COPY . .
RUN npm run build 2>&1

ENV NODE_ENV=production
ENV PORT=${PORT:-3000}
EXPOSE 3000
CMD ["npm", "start"]