# 部署指南（本地 / Linux 物理机 / Docker / Kubernetes）

本文档介绍如何把 **dsh-dbcheck 数据库巡检面板** 作为独立 Web 服务运行。

> **架构说明**：本项目本体是一个 DeepSeek Harness（DSH）插件——`index.js` 只注册 `/dbcheck/api/*`
> 后端路由，面板 `client.js` 由宿主的 webview 加载，浏览器标签页图标（favicon）等由宿主控制。
> 为了脱离宿主独立运行，仓库提供了 `scripts/dev-server.mjs`：它构造一个最小 Cordis ctx 复用
> **真实后端路由**，并在浏览器侧用迷你 CJS 加载器装配 React 19 加载 `client.js`，同源提供
> `/dbcheck/*`（免 CORS）。**本地、Linux 物理机、Docker、Kubernetes 几种方式都基于这一个入口**，行为与插件内一致。

- 页面地址：`http://<host>:<port>/`
- 健康检查：`GET /dbcheck/api/meta`（返回 200 即后端就绪，适合做容器 / K8s 探针）
- 标签页图标：由服务器同源提供根目录 `icon.svg`（`<link rel="icon" href="/icon.svg">`），不依赖任何外部图片。

---

## 0. 前置条件

- Node.js **22.13+**（SQLite 存储后端依赖内置 `node:sqlite`，此版本起无需实验标志；与仓库 CI 使用的 Node 22 一致）。
- 只在需要 **PDF 导出** 时，机器上要有 Chrome / Edge / Chromium（可用 `DSH_DBCHECK_CHROME` 指定可执行文件路径）；缺失时其它功能不受影响，仅 PDF 导出会明确报错。

---

## 1. 本地运行

```bash
# 安装依赖（react / react-dom 在 devDependencies，独立运行也要装，故不要 --omit=dev）
npm install

# 若改过 client/ui.js，先重新生成浏览器半片；仓库已带构建好的 client.js，可直接跳过
npm run build

# 启动（默认监听 127.0.0.1:5173，状态隔离在 .devserver/state）
npm run dev
# 等价：node scripts/dev-server.mjs
```

打开 <http://127.0.0.1:5173/>，面板里选「演示实例」即可不连真实数据库跑巡检。

**自定义监听地址 / 端口 / 状态目录**（Windows PowerShell 用 `$env:`，且命令分隔用 `;` 不用 `&&`）：

```bash
# Linux / macOS
HOST=0.0.0.0 PORT=8080 DSH_DBCHECK_DIR=/var/lib/dsh-dbcheck npm run start

# Windows PowerShell
$env:HOST="0.0.0.0"; $env:PORT="8080"; $env:DSH_DBCHECK_DIR="D:\dsh-dbcheck-data"; npm run start
```

- `npm run dev` 与 `npm run start` 都跑同一个 `scripts/dev-server.mjs`；`start` 是约定的生产式启动入口，监听地址与端口由环境变量决定。
- 命令行端口参数优先级最高：`node scripts/dev-server.mjs 9000` 会覆盖 `PORT`。

---

## 2. Linux 物理机部署（systemd 常驻服务）

在一台 Linux 主机（物理机 / 虚拟机）上直接把面板作为常驻服务运行，用 systemd 托管开机自启与崩溃重启，可选用 Nginx 反向代理加 TLS 与登录鉴权。清单在 `deploy/systemd/` 与 `deploy/nginx/`。

### 2.1 准备环境

```bash
# 安装 Node.js 22.13+（以 Debian/Ubuntu nodesource 为例；其它发行版按其官方源）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v        # 应 >= v22.13

# 可选：PDF 导出需要浏览器（不装则仅 PDF 导出不可用，其它功能不受影响）
sudo apt-get install -y --no-install-recommends chromium
```

### 2.2 创建专用用户与目录

```bash
# 专用系统用户，禁止登录
sudo useradd --system --home /opt/dsh-dbcheck --shell /usr/sbin/nologin dsh-dbcheck
# 代码目录与状态目录（状态目录存放 SQLite 库 / store.json / 密钥）
sudo mkdir -p /opt/dsh-dbcheck /var/lib/dsh-dbcheck /etc/dsh-dbcheck
sudo chown -R dsh-dbcheck:dsh-dbcheck /var/lib/dsh-dbcheck
```

### 2.3 放置代码并构建

```bash
# 方式一：git clone（把 <tag> 换成目标版本，如 v0.3.0）
sudo git clone --depth 1 --branch <tag> https://github.com/souvc/dsh-dbcheck.git /opt/dsh-dbcheck
# 方式二：把本地仓库打包上传后解压到 /opt/dsh-dbcheck

cd /opt/dsh-dbcheck
# 依赖与浏览器半片构建（react/react-dom 在 devDependencies，不能 --omit=dev）
sudo npm ci --no-audit --no-fund
sudo npm run build
# 让代码目录归服务用户所有（只读运行即可）
sudo chown -R dsh-dbcheck:dsh-dbcheck /opt/dsh-dbcheck
```

> 构建需要写 `client.js`，故先构建再交给服务用户；服务单元用 `ProtectSystem=strict` 让代码目录运行时只读，只有状态目录可写。

### 2.4 安装 systemd 服务

```bash
# 服务单元
sudo cp deploy/systemd/dsh-dbcheck.service /etc/systemd/system/
# 运行配置（按需改 HOST/PORT/DSH_DBCHECK_DIR/存储后端等）
sudo cp deploy/systemd/dsh-dbcheck.env.example /etc/dsh-dbcheck/dsh-dbcheck.env
sudo nano /etc/dsh-dbcheck/dsh-dbcheck.env
sudo chown dsh-dbcheck:dsh-dbcheck /etc/dsh-dbcheck/dsh-dbcheck.env
sudo chmod 600 /etc/dsh-dbcheck/dsh-dbcheck.env

# 若 node 不在 /usr/bin/node，改单元里的 ExecStart 为 `which node` 的绝对路径
which node

sudo systemctl daemon-reload
sudo systemctl enable --now dsh-dbcheck
```

### 2.5 验证与日常运维

```bash
systemctl status dsh-dbcheck              # 服务状态
journalctl -u dsh-dbcheck -f              # 实时日志
curl -fsS http://127.0.0.1:8080/dbcheck/api/meta >/dev/null && echo OK   # 后端就绪
sudo systemctl restart dsh-dbcheck        # 改完 env 后重启生效
```

浏览器打开 `http://<主机IP>:8080/`，面板里选「演示实例」即可不连真实数据库跑巡检；标签页图标由服务同源提供 `/icon.svg`。防火墙按需放行端口：`sudo ufw allow 8080/tcp`。

### 2.6 Nginx 反向代理 + TLS + 登录鉴权（对外暴露必做）

面板本身不鉴权，直接暴露端口等于任何人都能访问。生产建议只让 Nginx 对外，后端 `HOST` 改回 `127.0.0.1`：

```bash
sudo apt-get install -y nginx apache2-utils certbot python3-certbot-nginx
sudo htpasswd -c /etc/nginx/.dsh-dbcheck.htpasswd <用户名>   # 设置登录密码
sudo cp deploy/nginx/dsh-dbcheck.conf /etc/nginx/conf.d/
# 改 server_name / 证书路径，并把 env 的 HOST 改成 127.0.0.1 后 systemctl restart dsh-dbcheck
sudo certbot --nginx -d dbcheck.example.com                  # 自动签发并配置 TLS
sudo nginx -t && sudo systemctl reload nginx
```

之后通过 `https://dbcheck.example.com/` 访问，会先要求 basic-auth 登录。

### 2.7 升级与备份

```bash
# 升级：拉新代码 → 重装依赖 → 重新构建 → 重启
cd /opt/dsh-dbcheck && sudo git fetch --tags && sudo git checkout <新tag>
sudo npm ci --no-audit --no-fund && sudo npm run build && sudo systemctl restart dsh-dbcheck

# 备份（SQLite 模式）：状态目录整体备份，务必包含 secret.key，否则已存密码密文无法解密
sudo tar czf dsh-dbcheck-backup-$(date +%F).tgz -C /var/lib dsh-dbcheck
```

---

## 3. Docker 运行

### 3.1 构建镜像

```bash
# 清单在 deploy/docker/，命令从仓库根执行（构建上下文为根，.dockerignore 也在根）
docker build -f deploy/docker/Dockerfile -t dsh-dbcheck:0.3.0 .
```

镜像要点（见 `../deploy/docker/Dockerfile`）：
- 基于 `node:22-bookworm`（自带构建工具，可编译 oracledb / dmdb 等原生驱动）；
- `npm ci` 安装全部依赖（含 devDependencies，因为要拼装浏览器侧 React），再 `npm run build` 保证 `client.js` 与源一致；
- 以非 root 的 `node` 用户（uid 1000）运行，状态目录 `/data`；
- 内置 `HEALTHCHECK` 打 `/dbcheck/api/meta`。

### 3.2 直接运行（SQLite + 数据卷）

```bash
docker run -d --name dsh-dbcheck \
  -p 8080:8080 \
  -v dsh-dbcheck-data:/data \
  dsh-dbcheck:0.3.0
```

访问 <http://localhost:8080/>。数据（SQLite 库、密钥）持久化在命名卷 `dsh-dbcheck-data`。

### 3.3 docker compose（推荐）

```bash
# 默认 SQLite，一条命令起（清单在 deploy/docker/，命令从仓库根执行）
docker compose -f deploy/docker/docker-compose.yml up -d --build
# 访问 http://localhost:8080/
# 看日志：docker compose -f deploy/docker/docker-compose.yml logs -f dbcheck
# 停止：docker compose -f deploy/docker/docker-compose.yml down

# 改用外部 MySQL 存储后端（会同时拉起一个 MySQL 8.4）
DSH_DBCHECK_STORE=mysql docker compose -f deploy/docker/docker-compose.yml --profile mysql-store up -d --build
```

compose 里 MySQL 的账号密码等通过环境变量注入（`MYSQL_ROOT_PASSWORD` / `MYSQL_PASSWORD`），生产请改用 secret 管理并修改默认值。

### 3.4 容器内导出 PDF（可选）

默认镜像不含浏览器，PDF 导出不可用。需要时编辑 `../deploy/docker/Dockerfile`，取消安装 Chromium 的两行注释并重新构建：

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends chromium && rm -rf /var/lib/apt/lists/*
ENV DSH_DBCHECK_CHROME=/usr/bin/chromium
```

---

## 4. Kubernetes 部署

清单在 `deploy/kubernetes/`，用 kustomize 一键部署。

### 4.1 构建并推送镜像

```bash
docker build -f deploy/docker/Dockerfile -t registry.example.com/dsh-dbcheck:0.3.0 .
docker push registry.example.com/dsh-dbcheck:0.3.0
```

把 `deploy/kubernetes/kustomization.yaml` 里 `images.newName` 改成你的仓库地址（`newTag` 改成对应标签）。

### 4.2 部署

```bash
kubectl apply -k deploy/kubernetes
kubectl -n dsh-dbcheck rollout status deploy/dsh-dbcheck
kubectl -n dsh-dbcheck get pods,svc,pvc
```

默认资源：`Namespace` + `ConfigMap`（非敏感配置）+ `PVC`（1Gi，SQLite 状态）+ `Deployment`（单副本）+ `Service`（ClusterIP:8080）。

本地验证（端口转发）：

```bash
kubectl -n dsh-dbcheck port-forward svc/dsh-dbcheck 8080:8080
# 浏览器打开 http://localhost:8080/
```

清单文件：

| 文件 | 作用 |
| --- | --- |
| `namespace.yaml` | 命名空间 `dsh-dbcheck` |
| `configmap.yaml` | `HOST/PORT/NODE_ENV/DSH_DBCHECK_DIR/DSH_DBCHECK_STORE` 等非敏感配置（含切外部库的注释模板） |
| `pvc.yaml` | SQLite 状态库与密钥的持久卷（ReadWriteOnce，1Gi） |
| `deployment.yaml` | 单副本 Deployment，`envFrom` ConfigMap +（可选）Secret，`/data` 挂载卷，`/dbcheck/api/meta` 就绪与存活探针，非 root 运行 |
| `service.yaml` | ClusterIP 服务，暴露 8080 |
| `secret.example.yaml` | 可选 Secret 模板（加密主密钥 / 外部库密码），Deployment 对其用 `optional: true`，不填也能起 |
| `ingress.yaml` | 可选 Ingress 示例（默认不启用，含鉴权提醒） |
| `kustomization.yaml` | 聚合以上资源，统一命名空间与镜像标签 |

### 4.3 改用外部 MySQL / PostgreSQL 存储

编辑 `configmap.yaml`：把 `DSH_DBCHECK_STORE` 改为 `mysql` 或 `postgres`，取消对应连接参数注释；把连接密码写进 `secret.example.yaml`（复制为 `secret.yaml`）并在 `kustomization.yaml` 的 `resources` 里启用它，然后重新 `kubectl apply -k deploy/kubernetes`。

### 4.4 对外暴露与安全（务必阅读）

**独立运行模式的面板没有内置登录鉴权**（在 DSH 宿主里由宿主统一鉴权）。对公网暴露前，必须在 Ingress / 网关层加认证（basic-auth、OAuth2-proxy、内网白名单等）并启用 TLS，否则任何人都能查看巡检数据与数据源连接信息（密码字段接口层已剥离，但仍属敏感）。`ingress.yaml` 顶部有对应提醒与 basic-auth 示例。

---

## 5. 环境变量参考

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址；容器 / K8s 必须设 `0.0.0.0` 才能对外 |
| `PORT` | `5173` | 监听端口（命令行第一个参数优先于 `PORT`；镜像默认 `8080`） |
| `DSH_DBCHECK_DIR` | `~/.dsh/dsh-dbcheck`（`npm run dev` 下为 `.devserver/state`） | 状态目录：SQLite 库 `state.db`、`store.json`、密钥 `secret.key` 都落这里 |
| `DSH_DBCHECK_STORE` | `sqlite` | 存储后端：`sqlite` / `mysql` / `postgres` |
| `DSH_DBCHECK_MYSQL_URL` 或 `DSH_DBCHECK_MYSQL_HOST/PORT/USER/PASSWORD/DATABASE` | — | MySQL 存储后端连接（URL 优先） |
| `DSH_DBCHECK_PG_URL` 或 `DSH_DBCHECK_PG_HOST/PORT/USER/PASSWORD/DATABASE` | — | PostgreSQL 存储后端连接（URL 优先） |
| `DSH_DBCHECK_SECRET_KEY` | 自动生成到 `<数据目录>/secret.key` | 数据源密码 AES-256-GCM 加密主密钥；多副本 / 卷可能重建时建议显式固定 |
| `DSH_DBCHECK_CHROME` | 自动探测本机 Chrome/Edge | PDF 导出用的浏览器可执行文件路径 |

> 存储后端相关变量在**模块加载时**读取，必须在进程启动前设好（`dev-server.mjs` 已在 import `index.js` 之前处理 `DSH_DBCHECK_DIR`）。

---

## 6. 运维注意事项

- **副本数与定时巡检**：调度器（每 20 秒 tick）在每个进程内独立运行，**多副本会导致同一计划被重复触发**；且 SQLite 状态库在 ReadWriteOnce 卷上无法被多 Pod 共享。因此 K8s 清单固定 `replicas: 1` 且用 `Recreate` 策略。确需横向扩容，请改用外部 MySQL/PostgreSQL 存储后端，并自行保证调度不重复（当前未内置选主）。
- **数据持久化与备份**：SQLite 模式下备份 `/data`（含 `state.db`、`store.json`、`secret.key`）即可；`secret.key` 丢失会导致已存的数据源密码密文无法解密，务必一起备份。外部数据库模式下按对应数据库的备份策略即可。
- **只读边界**：巡检 SQL 只有 `SELECT / SHOW / PRAGMA`，不会修改被巡检的目标库；建议用只读账号连接生产库。
- **健康探针**：`GET /dbcheck/api/meta` 返回 200 表示后端路由与存储状态就绪，可直接用作 Docker `HEALTHCHECK` 与 K8s `readiness/liveness` 探针。
- **升级**：重新构建镜像并滚动更新即可；SQLite 库文件向后兼容，切换存储后端不会自动迁移旧数据（详见 README「存储后端」）。
