# One image for both halves; the controller is started with `node controller.mjs`.
FROM node:22-alpine
WORKDIR /app
COPY proxy.mjs controller.mjs ./
RUN chmod 644 proxy.mjs controller.mjs
USER node
CMD ["node","proxy.mjs"]
