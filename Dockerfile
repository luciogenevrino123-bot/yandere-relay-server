FROM node:20-alpine
WORKDIR /app
COPY package.json server.js ./
ENV NODE_ENV=production
ENV PORT=8080
ENV TCP_PORT=7777
EXPOSE 8080 7777
CMD ["node", "server.js"]
