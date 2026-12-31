FROM node:24-bookworm-slim
WORKDIR /opt/world
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund && npm cache clean --force
COPY index.html sw.js server.cjs ./
USER node
ENV PORT=8080
EXPOSE 8080
CMD ["node","server.cjs"]
