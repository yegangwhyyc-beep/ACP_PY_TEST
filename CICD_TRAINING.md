# TRAE Agent Chat 部署到火山引擎 VKE —— GitHub Actions CI/CD 培训文档

> 面向对象：需要接手本项目的部署/运维，或第一次接触 GitHub Actions + Docker + Kubernetes 的新人。
> 目标：读完能理解整套自动化部署是怎么跑起来的，并能独立完成一次「改代码 → 自动构建 → 自动部署 → 验证」的完整闭环。

---

## 1. 我们要做什么

把本地的 **TRAE Agent Chat** 项目（一个把 `traecli` 封装成 HTTP 服务的聊天应用）部署到**火山引擎容器服务 VKE（托管 Kubernetes）**上，并用 **GitHub Actions** 实现「推送代码就自动上线」。

整个链路：

```
改代码 → git push 到 GitHub main 分支
        → GitHub Actions 自动触发
        → 构建两个 Docker 镜像（后端 + 前端）
        → 推送到火山引擎镜像仓库（CR）
        → kubectl 把新镜像部署到 VKE 集群
        → 浏览器访问公网地址
```

---

## 2. 整体架构

### 2.1 部署形态

- 部署在 **VKE（托管 K8s）** 上，一个 **Pod** 里跑两个容器（共享网络命名空间）：
  - `web`：nginx，托管前端静态页 + 反代 `/api/`
  - `backend`：uvicorn + traecli（ACP 协议 Agent）
- 前端和后端**同域名/同入口**，由 nginx 反代到同 Pod 的 `127.0.0.1:8300`。

```
浏览器
  └─ http://<公网IP>:80
        └─ [Pod]
             ├─ web (nginx)  ──静态页 /usr/share/nginx/html
             │     └─ /api/ 反代 ──> 127.0.0.1:8300
             └─ backend (uvicorn:8300) ──> traecli (ACP stdio)
```

### 2.2 三个关键约束（为什么这样设计）

1. **必须单副本（`replicas: 1`）**：后端 `AgentManager` 是全局单例 + `asyncio.Lock` 串行化，会话驻留在内存里。横向扩展会导致会话丢失/并发混乱。
2. **更新策略用 `Recreate`**：先停旧 Pod 再起新 Pod，避免新旧会话并存。
3. **SSE 流式反代要关缓冲**：聊天是流式输出（Server-Sent Events），nginx 必须关 `proxy_buffering`、加长超时，否则前端会等很久才一次性收到全部内容。

### 2.3 traecli 的安装与认证

- **安装**：后端镜像构建时执行官方脚本 `curl -fsSL https://trae.cn/trae-cli/install_v2.sh | sh`，装到 `~/.local/bin/traecli`。
- **认证**：用 PAT（Personal Access Token）。token 通过 **K8s Secret** 注入为环境变量，容器启动时由 `entrypoint.sh` 执行 `traecli login --with-trae-pat`。**凭证不落进镜像、不进代码仓库**。

---

## 3. 核心概念速览（新人必读）

| 概念 | 一句话解释 |
|---|---|
| **GitHub Actions** | GitHub 自带的 CI/CD 平台。在 `.github/workflows/*.yml` 里定义「什么事件触发、跑哪些步骤」，push 到 GitHub 后自动执行。 |
| **workflow / job / step** | 层级关系：一个 workflow（工作流）包含多个 job（任务），一个 job 包含多个 step（步骤），step 顺序执行。 |
| **runner** | 实际执行 job 的机器。`ubuntu-latest` 是 GitHub 托管的 Linux 机器（在海外）。 |
| **Docker 镜像** | 把应用 + 依赖 + 运行环境打包成的一个只读模板，可重复部署。 |
| **镜像仓库 CR** | 存镜像的地方，本项目用火山引擎 CR（`xxx.cr.volces.com`）。 |
| **Kubernetes** | 容器编排平台。核心对象：`Deployment`（管理副本）、`Service`（暴露服务）、`Secret`（存敏感信息）、`Ingress`（域名路由）。 |
| **kubectl** | 操作 K8s 的命令行工具。 |
| **Secret（GitHub）** | 存在 GitHub 仓库设置里的敏感信息（密码/token），在 workflow 里用 `${{ secrets.XXX }}` 引用，不会明文出现在代码里。 |
| **SSE** | Server-Sent Events，服务端向浏览器单向推送的流式协议，本项目聊天用它实时返回内容。 |

---

## 4. 涉及文件清单

| 文件 | 作用 |
|---|---|
| `backend/Dockerfile` | 构建后端镜像（Python + traecli） |
| `backend/entrypoint.sh` | 容器启动脚本（登录 traecli + 启动服务） |
| `backend/.dockerignore` | 构建时排除 `.venv`、`__pycache__` 等 |
| `backend/config.toml` | 运行配置，含 `sandbox` profile |
| `frontend/Dockerfile` | 构建前端镜像（nginx） |
| `frontend/nginx.conf` | nginx 反代 + SSE 配置 |
| `deploy/deploy.yaml` | K8s 部署清单（Deployment + Service） |
| `.github/workflows/deploy.yml` | GitHub Actions 流水线定义 |
| `.gitignore` | 排除中间产物、依赖目录 |

---

## 5. 分步配置指南

### 5.1 后端容器化

**`backend/Dockerfile`**

```dockerfile
FROM python:3.13-slim

# 安装脚本必需的系统工具；slim 已自带 python3/sha256sum，补 curl 与 ca-certificates
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 1) Python 依赖（与 pyproject.toml 对齐）
COPY pyproject.toml uv.lock ./
RUN pip install --no-cache-dir \
    "agent-client-protocol>=0.12.1" \
    "fastapi>=0.162.0" \
    "uvicorn>=0.54.0"

# 2) 源码与配置
COPY trae_http.py trae.py config_loader.py ./
COPY config.toml ./
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# agent 工作目录（对应 config.toml sandbox profile 的 workdir）
RUN mkdir -p /workspace

# 3) 安装 traecli（官方脚本，装到 ~/.local/bin，含 rg/bwrap 托管依赖自动下载）
RUN curl -fsSL https://trae.cn/trae-cli/install_v2.sh | sh

ENV ACP_TRAE_BIN=/root/.local/bin/traecli \
    ACP_PROFILE=sandbox \
    PYTHONUNBUFFERED=1

EXPOSE 8300
ENTRYPOINT ["/entrypoint.sh"]
```

要点：
- `ACP_TRAE_BIN` 指向安装好的 traecli；`ACP_PROFILE=sandbox` 让程序读 `config.toml` 里的 `sandbox` profile。
- `--no-cache-dir` 和 `rm -rf /var/lib/apt/lists/*` 用于减小镜像体积。

**`backend/entrypoint.sh`**

```sh
#!/bin/sh
set -e

# 让 traecli 命令可直接调用（install 脚本写入的 PATH 在非交互容器不生效）
export PATH="$HOME/.local/bin:$PATH"

# PAT 认证：token 由 K8s Secret 注入环境变量，运行时登录（凭证落 ~/.trae）
if [ -n "${TRAECLI_PERSONAL_ACCESS_TOKEN:-}" ]; then
    echo "[entrypoint] traecli login --with-trae-pat"
    traecli login --with-trae-pat
fi

exec python /app/trae_http.py
```

要点：token 来自环境变量（由 K8s Secret 注入），容器每次启动时现场登录，凭证不写进镜像。

**`backend/config.toml` 的 sandbox profile**（关键字段）

```toml
[profiles.sandbox]
trae = ""                          # 留空回落 ACP_TRAE_BIN 环境变量
host = "0.0.0.0"                   # 监听全网卡，供同 Pod nginx 反代
port = 8300
model = ""
prompt_timeout = 120.0
yolo = true
debug = false
workdir = "/workspace"
```

> ⚠️ `yolo = true` 表示自动放行权限（跳过安全确认）。公网暴露有风险，正式生产建议改回 `false`。

### 5.2 前端容器化

**`frontend/Dockerfile`**

```dockerfile
FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html app.js style.css github-dark.min.css highlight.min.js marked.min.js /usr/share/nginx/html/
```

**`frontend/nginx.conf`**

```nginx
server {
    listen 80;
    server_name _;
    root /usr/share/nginx/html;
    index index.html;

    # 静态资源
    location / {
        try_files $uri $uri/ /index.html;
    }

    # 反代到同 Pod 后端（SSE 流式，必须关缓冲、加长超时）
    location /api/ {
        proxy_pass http://127.0.0.1:8300;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;

        # SSE 关键项
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        add_header X-Accel-Buffering no;
    }
}
```

要点：`proxy_pass http://127.0.0.1:8300` 反代到同 Pod 的后端容器（因为两个容器共享 Pod 网络命名空间）。

### 5.3 K8s 部署清单

**`deploy/deploy.yaml`**

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: trae-chat
  labels: { app: trae-chat }
spec:
  replicas: 1                 # 硬约束：不可横向扩展（AgentManager 单例 + 会话驻留内存）
  strategy:
    type: Recreate            # 单实例，避免新旧会话并存
  selector:
    matchLabels: { app: trae-chat }
  template:
    metadata:
      labels: { app: trae-chat }
    spec:
      containers:
        - name: backend
          image: ${BACKEND_IMAGE}
          ports: [{ containerPort: 8300 }]
          env:
            - name: ACP_PROFILE
              value: "sandbox"
            - name: TRAECLI_PERSONAL_ACCESS_TOKEN
              valueFrom:
                secretKeyRef:
                  name: trae-secret
                  key: token
          # 若 traecli 沙箱(bwrap)在容器内报权限错误，再逐级放开：
          #   securityContext: { allowPrivilegeEscalation: true }
          #   或改用 --yolo 跳过沙箱（不推荐公网暴露）
          readinessProbe:
            httpGet: { path: /api/health, port: 8300 }
            initialDelaySeconds: 10
            periodSeconds: 10
          livenessProbe:
            httpGet: { path: /api/health, port: 8300 }
            initialDelaySeconds: 30
            periodSeconds: 20

        - name: web
          image: ${WEB_IMAGE}
          ports: [{ containerPort: 80 }]
          readinessProbe:
            httpGet: { path: /, port: 80 }
            periodSeconds: 10

---
apiVersion: v1
kind: Service
metadata:
  name: trae-chat
spec:
  selector: { app: trae-chat }
  ports:
    - port: 80
      targetPort: 80
  type: LoadBalancer  # IP 直连：火山引擎自动创建 CLB 并分配公网 IP
```

要点：
- `${BACKEND_IMAGE}` / `${WEB_IMAGE}` 是占位符，由流水线里的 `envsubst` 替换成真实镜像地址，**不需要手动改**。
- `trae-secret` 里的 `token` 由流水线自动创建，也不用手动建。
- `type: LoadBalancer` 会让火山引擎分配一个公网 IP（`EXTERNAL-IP`），浏览器用它访问。

### 5.4 GitHub Actions 流水线

**`.github/workflows/deploy.yml`**

```yaml
name: Build & Deploy to Volcengine VKE

on:
  push:
    branches: [ main ]
  workflow_dispatch:        # 支持手动触发

env:
  # 火山引擎镜像仓库地址（按实际区域替换，如 cr-cn-shanghai.volces.com）
  REGISTRY: gangsanboxcr-cn-beijing.cr.volces.com
  # 镜像仓库命名空间（在火山引擎 CR 控制台创建）
  NAMESPACE: gang-cr
  # K8s 部署目标命名空间
  VKE_NAMESPACE: default

jobs:
  build-and-deploy:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v5  # v5 已切 Node 24，消除 Node 20 弃用警告

      # 用 git 提交短哈希作为镜像 tag，保证每次构建可追溯、可回滚
      - name: Set image tags
        id: meta
        run: |
          echo "backend=${REGISTRY}/${NAMESPACE}/trae-chat-backend:${GITHUB_SHA::7}" >> "$GITHUB_OUTPUT"
          echo "web=${REGISTRY}/${NAMESPACE}/trae-chat-web:${GITHUB_SHA::7}" >> "$GITHUB_OUTPUT"

      # 登录火山引擎镜像仓库（--password-stdin 避免密码出现在命令行/日志）
      - name: Login to Volcengine CR
        run: |
          echo "${{ secrets.VOLC_CR_PASSWORD }}" | \
            docker login "$REGISTRY" -u "${{ secrets.VOLC_CR_USERNAME }}" --password-stdin

      # 构建后端镜像（上下文为 backend/；Dockerfile 内会联网安装 traecli）
      - name: Build & push backend
        run: |
          docker build -f backend/Dockerfile \
            -t "${{ steps.meta.outputs.backend }}" backend/
          docker push "${{ steps.meta.outputs.backend }}"

      # 构建前端镜像（nginx 托管静态页 + 反代 /api）
      - name: Build & push web
        run: |
          docker build -f frontend/Dockerfile \
            -t "${{ steps.meta.outputs.web }}" frontend/
          docker push "${{ steps.meta.outputs.web }}"

      # 配置 kubectl 连接 VKE 集群（kubeconfig 从 Secret 注入，不落盘仓库）
      - name: Configure kubectl
        run: |
          mkdir -p ~/.kube
          echo "${{ secrets.VKE_KUBECONFIG }}" > ~/.kube/config

      # 把 traecli PAT 从 GitHub Secret 写入集群 Secret（运行时认证用，避免打进镜像）
      - name: Upsert traecli PAT secret
        run: |
          kubectl create secret generic trae-secret \
            --from-literal=token="${{ secrets.TRAECLI_PAT }}" \
            --dry-run=client -o yaml | kubectl apply -f -

      # 用 envsubst 替换 deploy.yaml 中的 ${BACKEND_IMAGE}/${WEB_IMAGE} 占位符后应用，
      # 再等待 Deployment 滚动就绪（最多 300s）
      - name: Deploy to VKE
        run: |
          BACKEND_IMAGE="${{ steps.meta.outputs.backend }}" \
          WEB_IMAGE="${{ steps.meta.outputs.web }}" \
            envsubst < deploy/deploy.yaml | \
            kubectl apply -n "$VKE_NAMESPACE" -f -
          kubectl -n "$VKE_NAMESPACE" rollout status deploy/trae-chat --timeout=300s
```

各 step 的作用（按顺序）：

1. **Checkout**：把仓库代码拉到 runner。
2. **Set image tags**：用 git 提交短哈希（`GITHUB_SHA::7`）拼出两个镜像的完整地址，写入输出供后续引用。
3. **Login to Volcengine CR**：登录火山引擎镜像仓库，后面 push 才有权限。
4. **Build & push backend / web**：分别构建并推送两个镜像。
5. **Configure kubectl**：把 kubeconfig 写入 runner，让 kubectl 能连到 VKE。
6. **Upsert traecli PAT secret**：把 traecli 的 PAT 从 GitHub Secret 写入 K8s Secret。
7. **Deploy to VKE**：用 `envsubst` 把镜像占位符替换成真实地址后 `kubectl apply`，并等待就绪。

### 5.5 配置 GitHub Secrets（必做）

仓库 → **Settings → Secrets and variables → Actions → New repository secret**，共 4 个：

| Secret 名 | 填什么 | 从哪拿 |
|---|---|---|
| `VOLC_CR_USERNAME` | 火山引擎 CR 登录用户名（AccessKey ID） | 火山引擎控制台 → IAM → 访问密钥 |
| `VOLC_CR_PASSWORD` | 火山引擎 CR 登录密码（SecretAccessKey） | 同上 |
| `VKE_KUBECONFIG` | VKE 集群 kubeconfig 全文 | VKE 控制台下载 |
| `TRAECLI_PAT` | traecli 的 Personal Access Token | traecli 登录后获取 |

---

## 6. 触发与观察

### 6.1 触发方式

- **自动触发**：`git push origin main` 后，`on: push → main` 会自动启动。
- **手动触发**：Actions 页面 → 选中 workflow → **Run workflow**（对应 `workflow_dispatch`）。

### 6.2 观察日志

进入仓库的 **Actions** 标签页 → 点进当次运行 → 逐步点开每个 step 看日志。判断顺序：`Checkout` → `Set image tags` → `Login` → `Build backend` → `Build web` → `Configure kubectl` → `Upsert secret` → `Deploy`。

**绿色 ✓** = 成功；**红色 ✗** = 失败（点开看具体报错）。

---

## 7. 部署后验证

流水线跑完后，验证服务是否正常：

```bash
# 1) 看 Pod 状态（应 Running，READY 1/1 或 2/2）
kubectl -n default get pods

# 2) 看后端日志（含 traecli 启动/登录信息）
kubectl -n default logs -l app=trae-chat -c backend

# 3) 拿公网 IP（EXTERNAL-IP 列）
kubectl -n default get svc trae-chat
```

浏览器访问 `http://<EXTERNAL-IP>`，页面顶栏的 API 地址会自动用同源相对路径。

> 说明：`kubectl` 是 GitHub 托管 runner 自带的（所以 CI 里能直接用）。你要在**本机**手动跑上面这些命令，才需要本机安装 kubectl 并配置好 kubeconfig。

---

## 8. 常见问题排查（FAQ）

### Q1：日志出现 `Node.js 20 is deprecated ... actions/checkout@v4`

这是**弃用警告，不是失败原因**。解决：把 `actions/checkout@v4` 升级到 `@v5`（v5 已切 Node 24）。改完后警告消失。

### Q2：`Login to CR` 报 `username is empty`（或 `-u ""`）

说明 `VOLC_CR_USERNAME` / `VOLC_CR_PASSWORD` 这两个 GitHub Secret **没配置或值为空**。去仓库 Settings 补上即可。

### Q3：`docker push` 卡很久（几十分钟）

**根因是跨境网络**：GitHub 托管 runner 在海外，火山引擎 CR 在国内，跨境上传慢，加上镜像偏大。

解决优先级：
1. **治本**：在国内（火山云 ECS）部署**自托管 runner**，把 `runs-on` 改成它，build+push 全在国内内网，速度量级提升。
2. **缓解**：第一次是全量 push，等它完成后，第二次靠 Docker 层去重会快很多（前提是 traecli 那层 digest 稳定）。
3. **build 也慢**：给 build 步骤加 layer 缓存（`docker/build-push-action` + `cache-from/cache-to`）。

### Q4：Pod 一直起不来，`readinessProbe` 失败

大概率是 traecli 的 bwrap 沙箱在容器内权限不足。按 [deploy.yaml](deploy/deploy.yaml) 注释逐级放开 `securityContext.allowPrivilegeEscalation`，或改 `--yolo`（不推荐公网）。

### Q5：后端日志显示 traecli 登录失败

检查 `TRAECLI_PAT` 这个 Secret 的值是否正确、是否过期，重新配置后重跑。

---

## 9. 关键注意事项

1. **务必单副本**：不要改 `replicas: 1`，后端有状态、不可水平扩展。
2. **凭证不进代码**：所有密码/token 一律走 GitHub Secret 或 K8s Secret，不要在 `deploy.yaml`、`Dockerfile` 里硬编码。
3. **改 env 变量要核对**：`REGISTRY` / `NAMESPACE` / `VKE_NAMESPACE` 在 `deploy.yml` 顶部，换区域/命名空间时记得同步。
4. **SSE 反代配置别删**：nginx 的 `proxy_buffering off` 等项是聊天流式输出能正常工作的前提。
5. **`.gitignore` 要排除中间产物**：`tempfile/`、`.trae-html-share-packages/` 等不入库。

---

## 10. 一图总结

```
git push main
   │
   ▼
GitHub Actions (ubuntu-latest，海外)
   ├─ checkout 代码
   ├─ 定镜像 tag (git SHA 短哈希)
   ├─ 登录火山 CR (AK/SK)
   ├─ build & push backend 镜像 ──┐
   ├─ build & push web 镜像 ──────┤──> 火山引擎 CR (北京)
   ├─ 配置 kubectl (kubeconfig)   │
   ├─ 写入 trae-secret (PAT)      │
   └─ envsubst + kubectl apply ───┴──> VKE 集群
                                          └─ Pod(web nginx + backend uvicorn/traecli)
                                               └─ Service(LoadBalancer) ──> 公网 IP
```
