FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS base
WORKDIR /runtime/companion

FROM base AS build
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig*.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM base AS tools
COPY image/codex/ /runtime/codex/
RUN npm ci --prefix /runtime/codex --omit=dev --ignore-scripts --no-audit --no-fund \
 && node -e 'require("node:fs").writeFileSync("/runtime/ca.pem", require("node:tls").rootCertificates.join("\n") + "\n")'

FROM base
COPY --from=tools /runtime/codex /runtime/codex
COPY --from=tools /runtime/ca.pem /runtime/ca.pem
COPY --from=build /runtime/companion/dist ./dist
COPY --from=build /runtime/companion/node_modules ./node_modules
COPY --chmod=0555 provider/codex /runtime/voice-provider/codex
COPY package.json ./
ENV PATH="/runtime/codex/node_modules/.bin:${PATH}" SSL_CERT_FILE=/runtime/ca.pem
USER 1000:1000
EXPOSE 8787
ENTRYPOINT ["node", "/runtime/companion/dist/main.js"]
CMD ["serve"]
