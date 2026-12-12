# Railway / Node — bot-boletos (Baileys + OCR Tesseract + Poppler)
FROM node:20-bookworm-slim

WORKDIR /app

# poppler-utils → pdftoppm (PDF→PNG nativo, sem depender de pdfjs canvas)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fontconfig \
    fonts-liberation \
    poppler-utils \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY . .

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "index.js"]
