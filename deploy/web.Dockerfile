# To'rtala frontend (admin + ochiq reyting + onlayn imtihon + ota-ona kabineti) ni yig'ib, Caddy ichida statik beradi.
# XOTIRA (1.7 GB server): BuildKit bosqichlarni parallel yig'adi. Vite buildlar KETMA-KET bo'lishi uchun har
# bosqichning `vite build` qadami oldingi bosqich natijasiga soxta bog'langan (`COPY --from=<oldingi> ... /tmp/.after-*`).
# `npm ci` lar parallel qolishi mumkin. Tartib: admin -> publik -> exam -> parent (docs/OTA_ONA_REJA.md, 10.3).
# Build konteksti: uchala repo ning ota papkasi (serverda /opt/yuksalish) —
# docker-compose.prod.yml da `context: ..` va `dockerfile: Yuksalish_backend/deploy/web.Dockerfile`.
# Ignore qoidalari: web.Dockerfile.dockerignore (BuildKit talab qilinadi).

FROM node:22-alpine AS admin
WORKDIR /app
COPY Yuksalish_Front/admin/package.json Yuksalish_Front/admin/package-lock.json ./
RUN npm ci
COPY Yuksalish_Front/admin/ ./
ARG VITE_PUBLIC_URL
# PWA kill-switch: 1 bo'lsa admin service worker o'zini o'chiradi (avariya holati uchun)
ARG VITE_PWA_KILL=0
# Vite da process.env dagi VITE_* o'zgaruvchilar .env.production fayldagidan ustun turadi
ENV VITE_API_BASE_URL=/api/v1 \
    VITE_PUBLIC_URL=$VITE_PUBLIC_URL \
    VITE_PWA_KILL=$VITE_PWA_KILL \
    NODE_OPTIONS=--max-old-space-size=1536
# Serverda (1.7 GB RAM) faqat vite build: vue-tsc (tip tekshiruvi) xotira yetmasligiga olib keladi
# ("JavaScript heap out of memory"). Tip tekshiruvi har commit'dan oldin lokalda `npm run build` bilan bajariladi.
RUN npx vite build

FROM node:22-alpine AS publik
WORKDIR /app
COPY Yuksalish-publik/package.json Yuksalish-publik/package-lock.json ./
RUN npm ci
COPY Yuksalish-publik/ ./
ENV VITE_API_BASE_URL=/api/v1 \
    NODE_OPTIONS=--max-old-space-size=1536
# Ketma-ketlik: admin build tugaguncha kutadi
COPY --from=admin /app/dist/index.html /tmp/.after-admin
# admin bosqichidagi kabi: serverda faqat vite build (tip tekshiruvi lokalda)
RUN npx vite build

# Onlayn imtihon ilovasi (o'quvchi tomoni): alohida SPA, admin kodi bilan umumiy emas, PWA/service worker yo'q.
# Boshqa bosqichlar kabi: serverda faqat vite build (tip tekshiruvi lokalda: `npm run build`), xotira chegarasi bilan.
FROM node:22-alpine AS exam
WORKDIR /app
COPY Yuksalish_Front/exam/package.json Yuksalish_Front/exam/package-lock.json ./
RUN npm ci
COPY Yuksalish_Front/exam/ ./
ENV NODE_OPTIONS=--max-old-space-size=1536
# Ketma-ketlik: publik build tugaguncha kutadi
COPY --from=publik /app/dist/index.html /tmp/.after-publik
RUN npx vite build

# Ota-ona kabineti (parents.yuksalish-edu.uz): alohida SPA, service worker yo'q, API bir originda (/api/v1)
FROM node:22-alpine AS parent
WORKDIR /app
COPY Yuksalish_Front/parent/package.json Yuksalish_Front/parent/package-lock.json ./
RUN npm ci
COPY Yuksalish_Front/parent/ ./
ENV VITE_API_BASE_URL=/api/v1 \
    NODE_OPTIONS=--max-old-space-size=1536
# Ketma-ketlik: exam build tugaguncha kutadi
COPY --from=exam /app/dist/index.html /tmp/.after-exam
RUN npx vite build

FROM caddy:2-alpine
COPY Yuksalish_backend/deploy/Caddyfile /etc/caddy/Caddyfile
COPY --from=admin /app/dist /srv/admin
COPY --from=publik /app/dist /srv/public
COPY --from=exam /app/dist /srv/exam
COPY --from=parent /app/dist /srv/parent
