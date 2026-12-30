# 文件服务镜像。构建上下文是仓库根目录(要用根上的锁文件):
#   docker build -f services/files/Dockerfile -t gugu-files:<sha> .
# 基础镜像按 index digest 钉死(amd64 / arm64 同一个 digest),取自 Docker Hub。
ARG NODE_IMAGE=docker.io/library/node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

FROM ${NODE_IMAGE} AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/files-core packages/files-core
COPY services/files services/files
# 只装这个包的运行依赖,按根上的锁文件,导出成一个自带 node_modules 的独立目录。
RUN pnpm --filter @gugu-backend/files deploy --prod --legacy /out

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /out /app
USER node
# 18320:/files 与 WebSocket(nginx 的 /files/ 转到这里);18321:/healthz、/stats,❌ 经 nginx 暴露。
EXPOSE 18320 18321
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${FILES_ADMIN_PORT:-18321} && printf 'GET /healthz HTTP/1.0\\r\\n\\r\\n' >&3 && read -r status <&3 && [[ $status == *' 200 '* ]]"]
CMD ["node", "src/main.mjs"]
