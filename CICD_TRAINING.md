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
        → 自托管 runner（北京 ECS）构建两个 Docker 镜像（后端 + 前端）
        → 推送到火山引擎镜像仓库（CR）
        → kubectl 把新镜像部署到 VKE 集群
        → 浏览器访问公网地址
```

> **为什么用自托管 runner 而不是 GitHub 托管的 `ubuntu-latest`？**
> 托管 runner 在海外，有两个致命问题：① 连不上 VKE 集群（无论内网还是公网 API Server 都超时）；② 推镜像到北京 CR 跨境要 50+ 分钟。所以把 runner 部署到**北京 ECS** 上，全程国内内网，又快又稳。

---

## 2. 整体架构

### 2.1 部署形态

- **构建**：在北京 ECS 上装 **GitHub 自托管 runner**，执行 `docker build/push` + `kubectl`。
- **部署**：VKE（托管 K8s）上一个 **Pod** 里跑两个容器（共享网络命名空间）：
  - `web`：nginx，托管前端静态页 + 反代 `/api/`
  - `backend`：uvicorn + traecli（ACP 协议 Agent）
- 前端和后端**同域名/同入口**，由 nginx 反代到同 Pod 的 `127.0.0.1:8300`。
- 前端 API 走**同源相对路径 `/api`**（不需要手动填 IP）。

```
浏览器
  └─ http://<公网IP>:80
        └─ Service(LoadBalancer) ──> [Pod]
             ├─ web (nginx)  ──静态页 /usr/share/nginx/html
             │     └─ /api/ 反代 ──> 127.0.0.1:8300
             └─ backend (uvicorn:8300) ──> traecli (ACP stdio)
```

### 2.2 三个关键约束（为什么这样设计）

1. **必须单副本（`replicas: 1`）**：后端 `AgentManager` 是全局单例 + `asyncio.Lock` 串行化，会话驻留在内存里。横向扩展会导致会话丢失/并发混乱。
2. **更新策略用 `Recreate`**：先停旧 Pod 再起新 Pod，避免新旧会话并存。
3. **SSE 流式反代要关缓冲**：聊天是流式输出（Server-Sent Events），nginx 必须关 `proxy_buffering`、加长超时，否则前端会等很久才一次性收到全部内容。

### 2.3 镜像拉取凭证（imagePullSecret）

VKE 节点从**私有镜像仓库 CR** 拉镜像时，必须带认证凭证，否则报 `pull access denied`。做法：

- 用 `kubectl create secret docker-registry` 创建一个 `volc-cr-secret`（凭证来自 GitHub Secret 的 CR 用户名/密码）。
- Pod 通过 `imagePullSecrets: [volc-cr-secret]` 引用它。

### 2.4 traecli 的安装与认证

- **安装**：后端镜像构建时执行官方脚本 `curl -fsSL https://trae.cn/trae-cli/install_v2.sh | sh`，装到 `~/.local/bin/traecli`。
- **认证**：用 PAT（Personal Access Token）。token 通过 **K8s Secret** 注入为环境变量，容器启动时由 `entrypoint.sh` 执行 `traecli login --with-trae-pat`。**凭证不落进镜像、不进代码仓库**。

---

## 3. 核心概念速览（新人必读）

| 概念 | 一句话解释 |
|---|---|
| **GitHub Actions** | GitHub 自带的 CI/CD 平台。在 `.github/workflows/*.yml` 里定义「什么事件触发、跑哪些步骤」，push 到 GitHub 后自动执行。 |
| **workflow / job / step** | 层级关系：一个 workflow（工作流）包含多个 job（任务），一个 job 包含多个 step（步骤），step 顺序执行。 |
| **runner** | 实际执行 job 的机器。`ubuntu-latest` 是 GitHub 托管的 Linux 机器（海外）；**self-hosted** 是部署在自己机器上（本项目用北京 ECS）。 |
| **Docker 镜像** | 把应用 + 依赖 + 运行环境打包成的一个只读模板，可重复部署。 |
| **镜像仓库 CR** | 存镜像的地方，本项目用火山引擎 CR（`gangsanboxcr-cn-beijing.cr.volces.com`）。 |
| **imagePullSecret** | K8s 里存私有镜像仓库登录凭证的 Secret，节点拉镜像时用来认证。 |
| **Kubernetes** | 容器编排平台。核心对象：`Deployment`（管理副本）、`Service`（暴露服务）、`Secret`（存敏感信息）。 |
| **kubectl** | 操作 K8s 的命令行工具。 |
| **Secret（GitHub）** | 存在 GitHub 仓库设置里的敏感信息（密码/token），在 workflow 里用 `${{ secrets.XXX }}` 引用，不会明文出现在代码里。 |
| **SSE** | Server-Sent Events，服务端向浏览器单向推送的流式协议，本项目聊天用它实时返回内容。 |
| **CoreDNS** | K8s 集群内的 DNS 服务，Pod 之间和 Pod 访问外网域名都要靠它解析。 |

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
| `frontend/app.js` | 前端逻辑，API 走同源相对路径 `/api` |
| `deploy/deploy.yaml` | K8s 部署清单（Deployment + Service + imagePullSecrets） |
| `.github/workflows/deploy.yml` | 完整 CI/CD 流水线（build + deploy） |
| `.github/workflows/deploy-only.yml` | 单独 CD 流水线（只部署，不构建） |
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

**前端 API 地址（同源相对路径）**

`frontend/app.js` 里，API 地址为空时走**同源相对路径 `/api`**（即 `fetch("/api/health")`）。通过 http(s) 访问时默认就是空地址，所以 nginx 部署下**无需手动填 API 地址**；只有本地 `file://` 打开才默认 `http://127.0.0.1:8300`。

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
      imagePullSecrets:
        - name: volc-cr-secret   # 拉取私有镜像仓库凭证（docker-registry 类型）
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
- `imagePullSecrets` 引用 `volc-cr-secret`，节点拉私有镜像靠它认证。
- `trae-secret`（PAT）和 `volc-cr-secret`（CR 凭证）都由流水线自动创建，不手动建。
- `type: LoadBalancer` 会让火山引擎分配一个公网 IP（`EXTERNAL-IP`），浏览器用它访问。

### 5.4 GitHub Actions 完整流水线

**`.github/workflows/deploy.yml`**（build + deploy）

```yaml
name: Build & Deploy to Volcengine VKE

on:
  push:
    branches: [ main ]
  workflow_dispatch:        # 支持手动触发

env:
  REGISTRY: gangsanboxcr-cn-beijing.cr.volces.com
  NAMESPACE: gang-cr
  VKE_NAMESPACE: default

jobs:
  build-and-deploy:
    runs-on: self-hosted    # 北京 ECS 自托管 runner（国内内网，快且能连 VKE）
    steps:
      - name: Checkout
        uses: actions/checkout@v5

      - name: Set image tags
        id: meta
        run: |
          echo "backend=${REGISTRY}/${NAMESPACE}/trae-chat-backend:${GITHUB_SHA::7}" >> "$GITHUB_OUTPUT"
          echo "web=${REGISTRY}/${NAMESPACE}/trae-chat-web:${GITHUB_SHA::7}" >> "$GITHUB_OUTPUT"

      - name: Login to Volcengine CR
        run: |
          echo "${{ secrets.VOLC_CR_PASSWORD }}" | \
            docker login "$REGISTRY" -u "${{ secrets.VOLC_CR_USERNAME }}" --password-stdin

      - name: Build & push backend
        run: |
          docker build -f backend/Dockerfile \
            -t "${{ steps.meta.outputs.backend }}" backend/
          docker push "${{ steps.meta.outputs.backend }}"

      - name: Build & push web
        run: |
          docker build -f frontend/Dockerfile \
            -t "${{ steps.meta.outputs.web }}" frontend/
          docker push "${{ steps.meta.outputs.web }}"

      - name: Configure kubectl
        run: |
          mkdir -p ~/.kube
          echo "${{ secrets.VKE_KUBECONFIG }}" > ~/.kube/config

      - name: Upsert traecli PAT secret
        run: |
          kubectl create secret generic trae-secret \
            --from-literal=token="${{ secrets.TRAECLI_PAT }}" \
            --dry-run=client -o yaml | kubectl apply -f -

      - name: Create imagePull secret
        run: |
          kubectl create secret docker-registry volc-cr-secret \
            --docker-server="$REGISTRY" \
            --docker-username="${{ secrets.VOLC_CR_USERNAME }}" \
            --docker-password="${{ secrets.VOLC_CR_PASSWORD }}" \
            --docker-email="not-used@example.com" \
            -n "$VKE_NAMESPACE" \
            --dry-run=client -o yaml | kubectl apply -f -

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
2. **Set image tags**：用 git 提交短哈希（`GITHUB_SHA::7`）拼出两个镜像的完整地址。
3. **Login to Volcengine CR**：登录火山引擎镜像仓库，后面 push 才有权限。
4. **Build & push backend / web**：分别构建并推送两个镜像。
5. **Configure kubectl**：把 kubeconfig 写入 runner，让 kubectl 连到 VKE。
6. **Upsert traecli PAT secret**：把 traecli PAT 写入 K8s Secret。
7. **Create imagePull secret**：把 CR 凭证写成 `docker-registry` 类型的 Secret，供节点拉镜像认证。
8. **Deploy to VKE**：`envsubst` 替换占位符后 `kubectl apply`，并等待就绪。

### 5.5 单独 CD 流水线（镜像已存在时只部署）

**`.github/workflows/deploy-only.yml`**：跳过 build/push，直接部署已有镜像，适合「镜像已推到 CR、只想验证/更新 VKE 部署」的场景。

```yaml
name: Deploy to VKE (CD only)

on:
  workflow_dispatch:
    inputs:
      image_tag:
        description: '镜像 tag（例如 git 短哈希 abc1234，backend/web 共用同一 tag）'
        required: true

env:
  REGISTRY: gangsanboxcr-cn-beijing.cr.volces.com
  NAMESPACE: gang-cr
  VKE_NAMESPACE: default

jobs:
  deploy:
    runs-on: self-hosted
    steps:
      - name: Checkout
        uses: actions/checkout@v5

      - name: Configure kubectl
        run: |
          mkdir -p ~/.kube
          echo "${{ secrets.VKE_KUBECONFIG }}" > ~/.kube/config

      - name: Upsert traecli PAT secret
        run: |
          kubectl create secret generic trae-secret \
            --from-literal=token="${{ secrets.TRAECLI_PAT }}" \
            --dry-run=client -o yaml | kubectl apply -f -

      - name: Create imagePull secret
        run: |
          kubectl create secret docker-registry volc-cr-secret \
            --docker-server="$REGISTRY" \
            --docker-username="${{ secrets.VOLC_CR_USERNAME }}" \
            --docker-password="${{ secrets.VOLC_CR_PASSWORD }}" \
            --docker-email="not-used@example.com" \
            -n "$VKE_NAMESPACE" \
            --dry-run=client -o yaml | kubectl apply -f -

      - name: Deploy to VKE
        run: |
          BACKEND_IMAGE="${REGISTRY}/${NAMESPACE}/trae-chat-backend:${{ inputs.image_tag }}" \
          WEB_IMAGE="${REGISTRY}/${NAMESPACE}/trae-chat-web:${{ inputs.image_tag }}" \
            envsubst < deploy/deploy.yaml | \
            kubectl apply -n "$VKE_NAMESPACE" -f -
          kubectl -n "$VKE_NAMESPACE" rollout status deploy/trae-chat --timeout=300s
```

手动触发时填 `image_tag`（backend/web 共用的 tag，即之前 build 时的 git 短哈希）。

### 5.6 配置 GitHub Secrets（必做）

仓库 → **Settings → Secrets and variables → Actions → New repository secret**，共 4 个：

| Secret 名 | 填什么 | 从哪拿 |
|---|---|---|
| `VOLC_CR_USERNAME` | 火山引擎 CR 登录用户名（AccessKey ID） | 火山引擎控制台 → IAM → 访问密钥 |
| `VOLC_CR_PASSWORD` | 火山引擎 CR 登录密码（SecretAccessKey） | 同上 |
| `VKE_KUBECONFIG` | VKE 集群 kubeconfig 全文（server 用同 VPC 内网 IP） | VKE 控制台下载 |
| `TRAECLI_PAT` | traecli 的 Personal Access Token | traecli 登录后获取 |

### 5.7 自托管 runner 搭建（关键前置）

因为托管 runner 连不上国内 VKE、推镜像又慢，必须在**北京 ECS**（与 VKE 同 VPC）上装自托管 runner。全新 ECS 上按顺序：

```bash
# 1) 装 Docker
curl -fsSL https://get.docker.com | sh
sudo systemctl enable --now docker

# 2) 给 Docker 配国内镜像加速器（否则拉不到 python/nginx 基础镜像）
sudo mkdir -p /etc/docker
sudo tee /etc/docker/daemon.json >/dev/null <<'EOF'
{
  "registry-mirrors": [
    "https://docker.m.daocloud.io",
    "https://docker.1panel.live",
    "https://dockerproxy.net"
  ]
}
EOF
sudo systemctl daemon-reload && sudo systemctl restart docker
docker pull python:3.13-slim   # 验证能拉通

# 3) 装 kubectl（版本对齐 VKE 集群 k8s 版本，如 v1.36.1）
curl -LO "https://dl.k8s.io/release/v1.36.1/bin/linux/amd64/kubectl"
chmod +x kubectl && sudo mv kubectl /usr/local/bin/

# 4) 建 runner 用户并加 docker 组（不要用 root 跑 runner）
sudo useradd -m -s /bin/bash runner
sudo usermod -aG docker runner
sudo su - runner -c "docker ps"   # 验证免 sudo 用 docker

# 5) 装 self-hosted runner（以 runner 用户身份）
sudo su - runner
mkdir actions-runner && cd actions-runner
curl -o actions-runner.tar.gz -L https://github.com/actions/runner/releases/download/v2.322.0/actions-runner-linux-x64-2.322.0.tar.gz
tar xzf actions-runner.tar.gz
./config.sh --url https://github.com/<owner>/<repo> --token <RUNNER_TOKEN>  # token 从 GitHub 控制台拿
sudo ./svc.sh install && sudo ./svc.sh start
```

> `./config.sh` 拒绝 root 执行（`Must not run with sudo`）。若坚持 root，加 `RUNNER_ALLOW_RUNASROOT=1`，但生产不建议。
> 装完 GitHub 该 runner 显示 `Idle`；`Offline` 说明服务没起（`sudo ./svc.sh start`）。

---

## 6. 触发与观察

- **自动触发**：`git push origin main` → `deploy.yml` 自动跑 build+deploy。
- **手动触发**：Actions 页面 → 选中 workflow → **Run workflow**。
  - `deploy.yml`：完整构建+部署。
  - `deploy-only.yml`：只部署（需填镜像 tag）。

观察日志：进入 **Actions** → 点进当次运行 → 逐步看每个 step。绿色 ✓ 成功，红色 ✗ 失败（点开看报错）。

---

## 7. 部署后验证

```bash
# 1) 看 Pod 状态（应 Running，READY 2/2）
kubectl -n default get pods

# 2) 看后端日志（应看到 traecli 登录成功 + uvicorn 启动）
kubectl -n default logs -l app=trae-chat -c backend --tail=30

# 3) 拿公网 IP（EXTERNAL-IP 列）
kubectl -n default get svc trae-chat
```

浏览器访问 `http://<EXTERNAL-IP>`，页面会自动连上后端（同源相对路径，无需手动填 API 地址），左上角状态点变绿即可聊天。

---

## 8. 常见问题排查（FAQ）

### Q1：`kubectl` 报 `dial tcp 172.31.x.x:6443: i/o timeout`

kubeconfig 指向的是 VKE **内网 IP**。托管 runner 在海外连不上内网，所以要么用自托管 runner（放同 VPC），要么把 kubeconfig 的 server 换成公网 IP。**注意**：公网 IP 海外 runner 也可能连不上（跨境），自托管 runner 是正解。

### Q2：`docker push` 到 CR 报 `EOF` 或卡几十分钟

跨境网络问题。换成国内自托管 runner 后，build+push 都在国内内网，速度量级提升。

### Q3：Pod 一直 `ImagePullBackOff`，`pull access denied`

私有仓库需要拉取凭证。确认两件事：
1. `volc-cr-secret`（`docker-registry` 类型）已创建、且用户名/密码对。
2. 镜像 tag 确实存在（build 流程用的是 **git 短哈希**，不是随便填的 `v1`）。

```bash
kubectl -n default describe pod -l app=trae-chat | sed -n '/Events:/,$p'  # 看是 invalid_token 还是 manifest unknown
```

### Q4：后端日志 `traecli login ... error sending request`

这是 **Pod 内没网**（DNS 解析不了 + 出不了公网），不是 PAT 认证失败。根因通常是集群节点 CPU 不足导致 CoreDNS 调度不上：

```bash
kubectl -n kube-system get pods | grep -i coredns   # 看是不是 Pending
kubectl describe nodes | grep -A8 "Allocated resources"  # 看 CPU 是不是满了
```

解决：给节点池扩容（见 Q5）。CoreDNS Running 后，Pod 才能解析 DNS、访问 Trae 云端登录。

### Q5：CoreDNS `Pending`，报 `Insufficient cpu`

节点 CPU 不够，连 CoreDNS 都调度不上。**扩容节点池**。注意：**改节点规格（如升到 8c32g）不会自动替换已有节点**，必须把「期望节点数」+1 才会新增一台新规格节点。新节点 Ready 后：

```bash
kubectl -n kube-system delete pod -l k8s-app=kube-dns   # 让 CoreDNS 重调度到新节点
```

### Q6：`docker build` 拉不到 `python:3.13-slim` / `nginx:alpine`（`i/o timeout`）

北京 ECS 拉 Docker Hub 跨境超时。给 ECS 的 Docker 配国内镜像加速器（见 5.7 第 2 步），`docker pull python:3.13-slim` 验证通过即可。

### Q7：前端显示「服务不可达（先启动 trae_http.py）」

前端 API 地址默认写死了 `http://127.0.0.1:8300`，浏览器访问公网 IP 时 `127.0.0.1` 指向自己电脑而非服务器。已修复为**同源相对路径**：通过 http(s) 访问时默认空地址 = `/api`，nginx 反代到后端。若还复现，强制刷新（`Cmd+Shift+R`）或清 localStorage。

### Q8：runner 在 GitHub 上显示 `Offline`

runner 服务没跑起来。在 ECS 上：

```bash
cd ~/actions-runner
sudo ./svc.sh install && sudo ./svc.sh start
sudo ./svc.sh status   # 应 active (running)
```

### Q9：`./config.sh` 报 `Must not run with sudo`

自托管 runner 默认禁止 root 跑。用普通用户（`runner`）执行；坚持 root 则加 `RUNNER_ALLOW_RUNASROOT=1`。

### Q10：镜像 tag 到底填什么？

build 流程用 git 提交短哈希（`GITHUB_SHA::7`，如 `37a5f3a`）打 tag。`deploy-only.yml` 手动触发填的 `image_tag` 就是它。去火山引擎 CR 控制台 → `gang-cr` 命名空间看实际有哪些 tag。

---

## 9. 关键注意事项

1. **务必单副本**：不要改 `replicas: 1`，后端有状态、不可水平扩展。
2. **凭证不进代码**：所有密码/token 走 GitHub Secret 或 K8s Secret，不要硬编码。
3. **runner 必须在国内**：托管 runner 连不上 VKE、推镜像跨境慢，自托管 runner（北京 ECS）是前提。
4. **Docker 要配镜像加速**：北京 ECS 拉 Docker Hub 需国内 mirror。
5. **节点池扩容要加节点数**：改规格不替换旧节点，必须 `期望节点数 +1`。
6. **SSE 反代配置别删**：nginx 的 `proxy_buffering off` 是聊天流式输出的前提。
7. **前端走同源相对路径**：不要在部署环境里手动填 `127.0.0.1` 或写死 IP。

---

## 10. 一图总结

```
git push main
   │
   ▼
GitHub Actions（自托管 runner · 北京 ECS）
   ├─ checkout 代码
   ├─ 定镜像 tag (git SHA 短哈希)
   ├─ 登录火山 CR (AK/SK)
   ├─ build & push backend 镜像 ──┐
   ├─ build & push web 镜像 ──────┤──> 火山引擎 CR (北京，内网快)
   ├─ 配置 kubectl (kubeconfig)   │
   ├─ 写 trae-secret (PAT)        │
   ├─ 写 volc-cr-secret (拉取凭证) │
   └─ envsubst + kubectl apply ───┴──> VKE 集群 (同 VPC 内网直连)
                                          └─ Pod(web nginx + backend uvicorn/traecli)
                                               │  imagePullSecrets: volc-cr-secret
                                               └─ Service(LoadBalancer) ──> 公网 IP ──> 浏览器
```
