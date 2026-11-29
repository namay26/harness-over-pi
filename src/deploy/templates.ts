import type { DeployConfig } from "./types.ts";

export const DOCKERFILE = `FROM node:24.11.1-bookworm-slim
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY app/package.json app/package-lock.json ./
RUN npm ci --include=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node app/ ./
RUN mkdir -p /app/.next /uploads && chown -R node:node /app/.next /uploads
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "-H", "0.0.0.0", "-p", "3000"]
`;

// Define a persistent database independently of individual application releases.
export function sharedCompose(config: DeployConfig): string {
  return `services:
  db:
    image: postgres:16-bookworm
    environment:
      POSTGRES_USER: \${POSTGRES_USER:-app}
      POSTGRES_DB: \${POSTGRES_DB:-app}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:?Set POSTGRES_PASSWORD in the remote environment file}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", 'pg_isready -U "$$POSTGRES_USER" -d "$$POSTGRES_DB"']
      interval: 2s
      timeout: 2s
      retries: 30
    restart: unless-stopped
volumes:
  pgdata:
    name: ${config.projectName}-pgdata
networks:
  default:
    name: ${config.projectName}-network
`;
}

// Define a release with independent build output and shared durable uploads.
export function releaseCompose(config: DeployConfig, release: string): string {
  return `services:
  app:
    image: ${config.projectName}:${release}
    build:
      context: .
      dockerfile: Dockerfile
    env_file:
      - \${DEPLOY_ENV_FILE:?Remote environment file is required}
    environment:
      NODE_ENV: production
      NEXT_TELEMETRY_DISABLED: "1"
      STORAGE_ROOT: /uploads
    volumes:
      - next-build:/app/.next
      - uploads:/uploads
    ports:
      - "\${DEPLOY_BIND:-127.0.0.1}:\${APP_PORT:?Application port is required}:3000"
    restart: unless-stopped
volumes:
  next-build:
    name: ${config.projectName}-${release}-next
  uploads:
    name: ${config.projectName}-uploads
networks:
  default:
    external: true
    name: ${config.projectName}-network
`;
}
