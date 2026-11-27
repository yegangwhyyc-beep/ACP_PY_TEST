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
