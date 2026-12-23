FROM node:26-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY LICENSE ./
COPY src ./src
RUN mkdir -m 700 /data && chown node:node /data
USER node
VOLUME /data
ENTRYPOINT ["node", "src/main.ts", "--env-from-process", "--data", "/data"]
