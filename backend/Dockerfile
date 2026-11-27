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
