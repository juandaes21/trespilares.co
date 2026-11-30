FROM node:22-alpine
WORKDIR /app
COPY connect-rest/server.mjs connect-rest/server.test.mjs ./
RUN node --test server.test.mjs
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
