FROM node:22-alpine
WORKDIR /app
RUN mkdir -p /app/node_modules /home/node/.claude && chown -R node:node /app /home/node/.claude
USER node
COPY --chown=node:node package*.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=node:node . .
ENV PORT=3000 NODE_ENV=production HOME=/home/node
EXPOSE 3000
CMD ["node", "server.js"]
