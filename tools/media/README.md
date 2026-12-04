# `@laodou/prepare-media`

Phase 1 离线 SDR 素材转码与 `manifest.json` 打包工具。

## 运行前置条件

1. `ffmpeg` 与 `ffprobe`（PATH 可用或通过 `--ffmpeg-bin` / `--ffprobe-bin` 传入）。
2. `python3`（含标准库 `fcntl` 与 `ctypes`；可通过 `LAODOU_PYTHON_BIN` 覆盖，用于内核 `O_NOFOLLOW | O_NONBLOCK` 排他锁与原子 `renamex_np`/`renameat2` 拒绝覆盖提交）。缺少可用的 `python3` 时会在探测素材与转码之前直接失败报错。

## 用法

```bash
./tools/media/prepare-media --plan ./batch-plan.json
```
