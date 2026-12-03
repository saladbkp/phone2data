FROM node:20-slim

# System deps:
#   chromium  → Puppeteer / WhatsApp Web
#   cairo/pango/librsvg → canvas native module (face-api image processing)
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    libcairo2-dev \
    libpango1.0-dev \
    libpng-dev \
    libpixman-1-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    pkg-config \
    build-essential \
    python3 \
 && rm -rf /var/lib/apt/lists/*

# Tell puppeteer to use system Chromium instead of downloading its own
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# tfjs-node bundles libtensorflow.so.2 under deps/lib — expose it to the linker
ENV LD_LIBRARY_PATH=/app/node_modules/@tensorflow/tfjs-node/deps/lib

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .

RUN mkdir -p /results /app/.wwebjs_auth

# /results  → mount your host results dir here
# /app/.wwebjs_auth → persist WA session across container restarts
VOLUME ["/results", "/app/.wwebjs_auth"]

# Default: run the filter.  Override CMD in docker-compose for the dashboard.
ENTRYPOINT ["node"]
CMD ["ws-filter.js", "--help"]
