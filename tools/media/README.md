# `@laodou/prepare-media`

Phase 1 离线 SDR 素材转码与 `manifest.json` 打包工具（实现于 [prepare-media.ts](./src/prepare-media.ts) 与 [cli.ts](./src/cli.ts)），产出可直接交付 N100 `/srv/tv-media/incoming/<batchId>/` 的标准批次包。

相关文档：[根目录 README](../../README.md) · [工程实现规格 §5](../../docs/tech-implementation-spec.md) · [Slice 4 自动化测试](../../tests/contracts/slice-4-prepare-media-and-deploy.test.ts)

---

## 1. 运行前置条件

1. **Node.js `>= 22` 且已构建 CLI 产物**：[./prepare-media](./prepare-media) 为 ESM 启动包装器，运行前须先在仓库根目录执行 `pnpm build`（或 `pnpm --filter @laodou/prepare-media build`）生成 `tools/media/dist/cli.js`。
2. **`ffmpeg` 与 `ffprobe`**：需在 `PATH` 中可用，或通过 CLI 参数 `--ffmpeg-bin` / `--ffprobe-bin` 指定。
3. **`python3`（标准库含 `fcntl` 与 `ctypes`）**：可通过环境变量 `LAODOU_PYTHON_BIN`（或 API 选项 `pythonBin`）覆盖。工具会在探测素材与转码之前优先预检 `python3`（用于内核 `O_NOFOLLOW | O_NONBLOCK` 排他锁与原子拒绝覆盖提交），不可用时立即失败报错，不浪费转码时间。

---

## 2. CLI 用法（对齐 `cli.ts`）

### 方式一：按批次计划 JSON 执行

```bash
./tools/media/prepare-media --plan ./batch-plan.json [--preset medium] [--crf 19] [--ffmpeg-bin ffmpeg] [--ffprobe-bin ffprobe]
```

`batch-plan.json` 字段合同（`BatchPlanSchema`，`.strict()` 校验禁止未知字段及重复 `(sourceKey, externalKey)`）：

```json
{
  "batchId": "launch-01",
  "outDir": "./prepared-batches",
  "items": [
    {
      "inputPath": "./raw/ep01.mp4",
      "sourceKey": "local-authorized",
      "externalKey": "waterways-s01e01",
      "title": "河水点解会转弯",
      "series": "河道讲古",
      "order": 10,
      "videoStreamIndex": 0,
      "audioStreamIndex": 0,
      "assumeSdrColor": "bt709"
    }
  ]
}
```

### 方式二：单条素材命令行直出

```bash
./tools/media/prepare-media \
  --batch-id launch-01 \
  --out-dir ./prepared-batches \
  --input ./raw/ep01.mp4 \
  --source-key local-authorized \
  --external-key waterways-s01e01 \
  --title "河水点解会转弯" \
  [--series "河道讲古"] [--order 10] \
  [--video-stream 0] [--audio-stream 0] \
  [--assume-sdr-color bt709] \
  [--preset medium] [--crf 19] \
  [--ffmpeg-bin ffmpeg] [--ffprobe-bin ffprobe]
```

> **输出约定**：成功时在 `stdout` 输出包含 `batchDir`、`manifestPath`、`manifest` 与 `itemReports` 的 JSON；若某条素材触发动态回退或高动态范围，会在 `stderr` 打印 `[REVIEW RECOMMENDED]` 人工复核提示。

---

## 3. 核心工程护栏与当前覆盖

* **严格视频标准**：拒收 HDR、10-bit 与隔行扫描素材；颜色标记缺失/歧义时默认拒收（仅当人工确认并传入 `--assume-sdr-color bt709` 时按 BT.709 处理）；对于容器标为 `field_order === 'unknown'` 但解码抽帧确认为逐行（`interlaced_frame === 0`）的流按逐行 SDR 放行；混源 SDR 自动执行精确 `colorspace=all=bt709` 像素转换、非 1:1 像素宽高比归一化、不放大偶数缩放至 `≤ 1920×1080`、超过 60fps 时压回 60fps，并按分辨率帧率计算 H.264 Level（`≤1080p30` 用 `4.1`，`1080p60` 用 `4.2`）加 `-movflags +faststart`。
* **双遍响度与解码复测**：Pass 1 测量 ➔ Pass 2 统一输出 `AAC-LC 2ch 48kHz` ➔ 完整解码复测确认 `-16 ± 1 LUFS` 且 **`True Peak ≤ -1.5 dBTP`**；若编码后超峰则按阶梯 `[-2, -2.5, -3, -3.5] dBTP` 自动重试，静音或超阈值直接拒收。
* **防破坏与原子发布**：
  * 永久不可变锁节点 `.prepare-<batchId>.lock` 以 `O_RDONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK` + `S_ISREG` 获取内核 `flock`，拒绝符号链接、目录与 FIFO 且永不截断；
  * 拒绝覆盖已存在的目标批次目录；先清理临时目录 `.tmp-*`，再用系统调用 `renamex_np(..., RENAME_EXCL)`（macOS）或 `renameat2(..., RENAME_NOREPLACE)`（Linux）完成单次原子发布（`fsync` 失败时回撤阶段目录）。
* **自动化测试**：已由 [slice-4-prepare-media-and-deploy.test.ts](../../tests/contracts/slice-4-prepare-media-and-deploy.test.ts) 与 [phase1-everyday-scenarios.test.ts](../../tests/contracts/phase1-everyday-scenarios.test.ts) 通过真实 `ffmpeg`/`ffprobe`、符号链接/FIFO/并发争抢、`--plan` 多片 CLI 批次、`EBUSY` 清理抛错与空目录 TOCTOU 回归验证（`pnpm check` 全绿），并由 [verify-real-media.mjs](../../scripts/verify-real-media.mjs) 配合 `pnpm verify:real-media` 完成真实广电样片转码实测。
