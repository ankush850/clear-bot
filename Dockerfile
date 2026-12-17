FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY index.js commands.js deploy-commands.js ./

ENV NODE_ENV=production

RUN chown -R node:node /app
USER node

CMD ["node", "index.js"]
