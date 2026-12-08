# Platform image. Grows with later phases (PostgREST, Nginx, API); for now it runs db-init and migrations.
FROM node:22-alpine3.22

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY db ./db
COPY contract ./contract
COPY sdk ./sdk

CMD ["node", "--import", "tsx", "src/db-init.ts"]
