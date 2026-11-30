# Roon: Toasted's Last.fm relay. No dependencies: Node and two files.
FROM node:22-alpine
WORKDIR /app
COPY core.js server.js ./
ENV DATA_DIR=/data PORT=8787 STATUS_PORT=8788
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787 8788
CMD ["node", "server.js"]
