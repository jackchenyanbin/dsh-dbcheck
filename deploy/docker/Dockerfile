# 数据库巡检面板 · 独立运行镜像
#
# 复用 scripts/dev-server.mjs：构造最小 Cordis ctx 捕获 index.js 的真实后端路由，
# 前端用浏览器迷你 CJS 加载器装配 React 19 并加载构建好的 client.js，同源提供 /dbcheck/* 免 CORS。
#
#   构建（从仓库根执行，上下文为根）：docker build -f deploy/docker/Dockerfile -t dsh-dbcheck:0.3.0 .
#   运行：docker run --rm -p 8080:8080 -v dsh-dbcheck-data:/data dsh-dbcheck:0.3.0
#   访问：http://localhost:8080/    健康检查：GET /dbcheck/api/meta

# Node 22（bookworm 全量镜像自带 python3/make/g++，可编译 oracledb / dmdb 等原生驱动；
# node:sqlite 在 Node 22.13+ 无需实验标志，与仓库 CI 使用的 Node 22 保持一致）
FROM node:22-bookworm

# PDF 导出调用本机 Chromium/Chrome 无头打印。如需在容器内导出 PDF，取消下面两行注释安装 Chromium
# 并把 DSH_DBCHECK_CHROME 指向可执行文件；不安装时其它功能不受影响，仅 PDF 导出会明确报错。
# RUN apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*
# ENV DSH_DBCHECK_CHROME=/usr/bin/chromium

WORKDIR /app

# 先装依赖，充分利用构建缓存（package*.json 不变则不重装）。
# react / react-dom 声明在 devDependencies，但独立运行服务器要用它们拼装浏览器侧 React，故不能 --omit=dev。
# COPY 源相对构建上下文（仓库根）解析，不能用 ../ 逃逸；上下文由 -f deploy/docker/Dockerfile . 或 compose 的 context: ../.. 定为根。
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 再拷贝源码并重新构建浏览器半片，保证镜像内 client.js 与源一致。
COPY . .
RUN npm run build

# 运行时配置：对外监听、生产模式、状态目录（建议挂载卷持久化）。
ENV HOST=0.0.0.0 \
    PORT=8080 \
    NODE_ENV=production \
    DSH_DBCHECK_DIR=/data

# 以非 root 用户运行；预建状态目录并授权（node_modules 只读即可，应用只写 /data）。
RUN mkdir -p /data && chown node:node /data
USER node

VOLUME ["/data"]
EXPOSE 8080

# 健康检查：直接打后端 meta 接口，用容器内 Node 发请求，无需额外安装 curl。
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/dbcheck/api/meta').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "scripts/dev-server.mjs"]
