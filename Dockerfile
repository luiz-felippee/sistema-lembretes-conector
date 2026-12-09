# Conector do Sistema de Lembretes — imagem leve para o plano free do Render (512 MB)
# node:20-slim + Chromium do sistema. O puppeteer NÃO baixa outro Chrome
# (PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1) e usa o Chromium instalado aqui.
FROM node:20-slim

ENV NODE_ENV=production \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=1 \
    CHROME_PATH=/usr/bin/chromium \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# Chromium + dependências mínimas para rodar headless. Sem --no-install-recommends
# a imagem fica bem maior; sem essas libs o Chrome nem abre no Render.
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libx11-6 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libxss1 \
    libxtst6 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

COPY server.js ./

# O Render injeta PORT. Não fixar porta aqui.
# Sessões e dados ficam no disco do serviço (efêmero no free: se o serviço
# for recriado, o QR precisa ser escaneado de novo — ver README.md).
RUN mkdir -p /app/data /app/sessions

EXPOSE 3000
CMD ["node", "server.js"]
