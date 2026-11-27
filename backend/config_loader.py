"""从 config.toml 读取运行 profile，用于在「本机 / 云沙箱」两种运行形态间切换。"""
from __future__ import annotations

import os
import tomllib
from pathlib import Path
from typing import Any

DEFAULT_CONFIG_NAME = "config.toml"

# 一个 profile 可覆盖的运行参数（与 trae_http.py 的 CLI 参数一一对应）
_PROFILE_KEYS = (
    "trae",
    "host",
    "port",
    "model",
    "prompt_timeout",
    "yolo",
    "debug",
    "workdir",
)


def load_profile(config_path: str | None, profile: str | None) -> dict[str, Any]:
    """返回指定 profile 的配置字典（只含被显式书写的键）。

    profile 取值优先级：显式 ``profile`` 参数 > ``ACP_PROFILE`` 环境变量 >
    配置文件里的 ``default_profile`` > ``"local"``。配置文件不存在或路径无效时
    返回空字典，由调用方回落内置默认值。
    """
    path = Path(config_path or DEFAULT_CONFIG_NAME)
    if not path.is_file():
        return {}
    with path.open("rb") as fh:
        data = tomllib.load(fh)

    profiles = data.get("profiles", {})
    chosen = profile or os.environ.get("ACP_PROFILE") or data.get("default_profile", "local")
    raw = profiles.get(chosen, {}) if isinstance(profiles, dict) else {}
    if not isinstance(raw, dict):
        return {}
    return {key: raw[key] for key in _PROFILE_KEYS if key in raw}