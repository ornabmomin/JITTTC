FROM node:27.0.0-alpha.0.1.0-alpine3.23
WORKDIR /app
COPY commute.js server.js ./
ENV NODE_ENV=production
EXPOSE 3000
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- http://localhost:3000/health || exit 1
CMD ["node", "server.js"]