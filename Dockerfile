FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server.js market-scanner.js index.html SLGL_COMPASS.pine README.md ./
ENV NODE_ENV=production
CMD ["npm", "start"]
