# Railway / Node — bot-boletos (Baileys + OCR Tesseract)
FROM node:20-bookworm-slim

WORKDIR /app

# Dependências de sistema mínimas (@napi-rs/canvas / pdfjs via pdf-to-img)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fontconfig \
    fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "index.js"]
