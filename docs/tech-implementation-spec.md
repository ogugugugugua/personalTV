# 「老豆私人内参台」工程实现规格书（Tech Implementation Spec）

> **文档状态**：正式工程实现基线（**v1.0** —— 经 Gemini + ChatGPT 两轮底层对抗评审定稿）  
> **当前实现状态（Phase 1 闭环 + Phase 2 切片 2.1–2.5 软件已实现）**：Phase 1 全 4 切片及 Phase 2 切片 2.1（Migration 002 与专题排期持久化）/ 2.2（回环 HTTP API 统一 Bearer 认证）/ 2.3（外源 MP4 断点投递、`ffprobe` + 响度复核入库与专题发布预检）/ 2.4（`apps/admin-web` 3-Tab 响应式 PWA 与同源静态托管）/ 2.5（大屏「今晚专题」直入卡、`3+1+1+1` 动态配额、已打开片架防强刷与坏集留号兜底）已落盘并通过 Mac 本地 `pnpm check`（13 测试文件 / 52 用例全绿，含 1 条 `raw/xinwen-lianbo/` 本地样片条件回归；另通过 `pnpm verify:real-media` 全量 5 条真实样片端到端实测）；N100 实体硬件装机、Linux x64 运行验收与 `Tailscale Serve` 可信代理身份联调待后续执行；PipeWire HDMI 路由、`evdev` 5 秒 Back 逃生键、双槽 `last-good` 外部看门狗与粤语 PTT 属于 Phase 3–4 后续开发。  
> **配套文档**：总览与命令见 [README.md](../README.md)；产品逻辑与阶段路线见 [architecture-and-mvp.md](./architecture-and-mvp.md)；显示光学与老花眼人因红线见 [display-spec.md](./display-spec.md)；后台与迷你专题周规范见 [02-admin-console-spec.md](./02-admin-console-spec.md)。  
> **目标受众**：单人开发者与所有参与编码的 AI Agent。本文档锁死进程拓扑、IPC 协议、Phase 1 五表 DDL、媒体交付格式、按键/音频硬件处理及自动化防写崩契约，**写代码时以此文档为直接技术合同**。

---

## 1. 运行时进程拓扑与部署边界（Debian 13 + Intel N100）

### 1.1 双 `systemd --user` 服务架构（单仓、同 UID `kiosk`）
放弃“单 Electron 主进程包打天下”（防止重启 UI 杀掉 SQLite/转码/收件），同时避免跨用户操作 PipeWire 产生宽泛 `sudo` 胶水。整机仅保留一个自动登录 Xorg/Openbox 的专用 `kiosk` 用户，开启 `loginctl enable-linger kiosk`，拆分两个独立进程树：

| systemd 用户单元 | 启动触发方式 | 权威职责边界 |
| :--- | :--- | :--- |
| **`edge-daemon.service`** | 挂到用户 `default.target`（`linger` 保障登录前即拉起，不等待 Xorg/PipeWire/外网） | **Phase 1 已实现**：独立 **Node 22** 运行时、独占 `better-sqlite3`（Electron 升级无须重编原生模块）、Unix Socket 控制面（`control.sock`）与运维管理面（`admin.sock` + `edge-admin` CLI）、批次原子导入、卷挂点与标识卫士、排期与手选所有权。<br>**Phase 2.1–2.3 已实现**：Migration 002（`schema_meta` / `inbox` / `config_revisions` / `campaign_revisions` / `campaign_episodes`）、`Phase2Repository`、绑定本地回环端口的后台 HTTP JSON API（现阶段统一强制 `Authorization: Bearer <token>`）以及外源 MP4 断点续传分块收件 + `85%` 容量保护 + `ffprobe`/`loudnorm` 入库与专题预检。<br>**Phase 2.4–4 规划**：5 秒 Back 逃生键（异步 `systemctl --user --no-block restart tv-kiosk.service`）、图形会话可用时的 PipeWire HDMI 路由、`Tailscale Serve` 可信代理身份联调与 `apps/admin-web` 静态托管（见 [02-admin-console-spec.md](./02-admin-console-spec.md)）。 |
| **`tv-kiosk.service`** | `~/.xsession`（`kiosk-xsession.sh`）与 Openbox 会话脚本（`openbox-autostart.sh`）校验 X11、`1920x1080@60`、`-dpms` 后通过内核 `flock` 令牌锁串行导入 `DISPLAY`/`XAUTHORITY` 并执行 `systemctl --user restart --no-block tv-session.target`（`PartOf=tv-session.target`） | **Phase 1 已实现**：极薄 **Electron** 壳；1080p 暖暗色 4 动作大屏 UI；单 `<video>` 播放器（`PlayerAdapter` + RVFC 防黑闪揭幕）；`app://kiosk/media/<sha256>` 只读 Range 流式媒体读取；前端纯 TS 模态焦点状态机与 `1.5s` `OK` 屏障。 |

### 1.2 两条独立故障恢复线与安全隔离红线
* **两条恢复指标分开验收**：
  1. **杀掉 `edge-daemon`**：当前正在播放的本地视频**不断播、可继续 seek**；daemon 拉起重连后若仍为同一 `playbackId`，Kiosk 保持原 `<video>` 并回传最新进度。
  2. **杀掉 `tv-kiosk`**：Electron 被终止时画面与声音会短暂中断，目标 **`≤ 1.5s`** 热重启拉起并从最近一次持久化检查点续播。
* **同 UID 边界与未来隔离升级**：
  * `edge-daemon` 与 `tv-kiosk` 必须处于独立 cgroup，严禁写 `PartOf=` 或 `BindsTo=` 把 daemon 生命周期绑死在 Kiosk 上；
  * Phase 1 仅导入 Mac 预处理的可信本地批次，N100 不执行外部网页加载、在线下载或转码；
  * 后续若接入外部官方播放页，强制使用独立 Electron session + `sandbox: true` + `contextIsolation: true` + `nodeIntegration: false` + 无 preload，默认拒麦克风与弹窗，不注册 `app://kiosk/media/` 协议；
  * 一旦开放自动处理收件里的任意第三方链接或在线 FFmpeg 转码，下载与转码必须拆入**独立低权限按任务 worker**（仅给作业目录与受限出网权限，物理隔离 SQLite、`$XDG_RUNTIME_DIR` 与图形会话）。

---

## 2. 控制面通信合同与本地媒体读取协议

### 2.1 Unix Stream Socket + 有长度上限的 NDJSON（仅 3 个方法 + 1 种推送）
* **通信路径**：`$XDG_RUNTIME_DIR/laodou-tv/control.sock`（私有目录权限 `0700`、Socket `0600`），仅 Electron `main` 连接；`preload.cjs` 仅向 `renderer` 暴露列明的少量安全方法。另有供运维 CLI（`edge-admin`）调用的私有 `$XDG_RUNTIME_DIR/laodou-tv/admin.sock`（提供 `authorize_source` / `import_batch` / `backup_db`）。
* **连接策略**：每条消息做运行时 schema 校验（`packages/contracts`）；同一时刻只接受一个活跃 Kiosk 连接，新连接替换旧连接；Phase 1 每次状态变更直接推完整 `snapshot`（8–12 集目录极小，省掉增量补发与重放 bug）。

| 方向 | 方法 / 消息 | 精确契约 |
| :--- | :--- | :--- |
| Kiosk ➔ daemon | `attach(protocolVersion)` | 在同一有序连接上先回完整 `snapshot`，再推后续变更。协议不兼容返回明确错误；断线重连一律重新 `attach`。 |
| Kiosk ➔ daemon | `select(commandId, daemonEpoch, revision, itemId, startMode)` | `startMode`: `'resume' \| 'fromStart'`。事务内校验可播性、写动作凭据、生成新 `playbackId` 与手选所有权，**SQLite 提交后才返回 ACK**。 |
| Kiosk ➔ daemon | `report(playbackId, seq, observation)` | `observation` 仅三种：`'checkpoint' \| 'ended' \| 'failed'`。`checkpoint` 带位置与播放意图，约每 5 秒及暂停/seek 时保存；`seq` 在当前连接内单调递增。 |
| daemon ➔ Kiosk | `snapshot` | 含 `daemonEpoch`、`revision`、可播目录、固定「继续看」入口、当前播放状态（`playbackId`、`itemId`、`assetSha256`、`resumePositionMs`、`playIntent`）。 |

**核心 ID 防错语义**：
* `daemonEpoch`：daemon 每次启动重新生成；`revision` 在当前 epoch 内对目录或播放决策严格递增（周期性检查点只落盘不升 revision）。Kiosk 收到旧快照直接丢弃。
* `playbackId`：标识一次播放决策并持久化。旧片的 `ended`、旧连接的报告、重复结束事件均无法推进当前排期。
* `commandId`：先查 SQLite 持久凭据再校 epoch/revision，覆盖**「事务已提交、ACK 丢失、daemon 又重启」**组合故障（同 ID 同载荷返原凭据，同 ID 不同载荷拒绝）。**界面画面只认最新 `snapshot`**，绝不让迟到 ACK 把已切走的节目切回来。
* **双时钟铁律**：排期与 `night_id` 用墙钟（`Asia/Shanghai`）；长按计时、1.5s 屏障、超时与重试间隔一律用单调时钟（`process.hrtime.bigint()` / `performance.now()`）。

### 2.2 本地受控媒体协议：`app://kiosk/media/<sha256>`
* 仅在可信 Electron session 上通过 `protocol.handle` 注册（`stream: true`），严禁整片 `readFile`。
* Electron `main` 根据最新 `snapshot` 维护**已发布哈希的内存白名单**，将 64 位小写 hex 哈希直接映射到固定根目录 `/srv/tv-media/objects/<sha256>.mp4`（`lstat` 校验仅接受普通文件、拒绝符号链接；daemon 断连期间保留白名单与当前播放器）。
* 使用成熟 `range-parser` 严格实现流式 Range 语义：
  * 无 `Range` 的 `GET` ➔ `200 OK`；
  * 有效单区间 `Range` ➔ `206 Partial Content` + 正确 `Content-Range` / `Content-Length`；
  * 不可满足区间 ➔ `416 Range Not Satisfiable`；
  * 完整支持 `HEAD`，请求中止时立即销毁文件流。

---

## 3. SQLite Phase 1 五张核心表 DDL 与向后兼容迁移契约

Phase 1 仅建 **5 张核心表**（Phase 2 收件上线与外源投递再按加法迁移增 `inbox`、`campaign_revisions`、`campaign_episodes`；独立下载重试时再增 `jobs`；整版配置发布时再增 `config_revisions`）。所有时间戳为毫秒整数；**每个写连接必设 `PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;`**；所有迁移按顺序短事务执行并同事务更新 `PRAGMA user_version`；活库备份走 SQLite Online Backup API。

```sql
-- Migration 001 (PRAGMA user_version = 1)
CREATE TABLE sources (
  source_key      TEXT PRIMARY KEY,
  display_name    TEXT NOT NULL,
  license_state   TEXT NOT NULL CHECK (license_state IN (
                    'offline_authorized', 'official_player_only', 'pending_review', 'topic_only'
                  )),
  permission_note TEXT NOT NULL,
  created_at_ms   INTEGER NOT NULL
);

CREATE TABLE items (
  item_id         TEXT PRIMARY KEY,
  source_key      TEXT NOT NULL REFERENCES sources(source_key),
  external_key    TEXT NOT NULL,
  title           TEXT NOT NULL,
  series          TEXT,
  series_order    INTEGER,
  asset_sha256    TEXT NOT NULL CHECK (length(asset_sha256) = 64),
  bytes           INTEGER NOT NULL CHECK (bytes > 0),
  duration_ms     INTEGER NOT NULL CHECK (duration_ms > 0),
  integrated_lufs REAL,
  true_peak_dbtp  REAL,
  ready_state     TEXT NOT NULL CHECK (ready_state IN ('ready', 'disabled')),
  imported_at_ms  INTEGER NOT NULL,
  UNIQUE (source_key, external_key)
);

CREATE TABLE play_progress (
  item_id         TEXT PRIMARY KEY REFERENCES items(item_id),
  asset_sha256    TEXT NOT NULL,
  position_ms     INTEGER NOT NULL CHECK (position_ms >= 0),
  updated_at_ms   INTEGER NOT NULL
);

CREATE TABLE events (
  event_id        TEXT PRIMARY KEY, -- select 命令直接用 commandId 实现耐久幂等
  occurred_at_ms  INTEGER NOT NULL,
  night_id        TEXT NOT NULL,    -- 按 Asia/Shanghai 中午 12:00 切分 YYYY-MM-DD
  kind            TEXT NOT NULL,
  origin          TEXT NOT NULL CHECK (origin IN ('user_app_key', 'auto_playout', 'synthetic_healthcheck')),
  item_id         TEXT REFERENCES items(item_id),
  payload_json    TEXT NOT NULL
);
CREATE INDEX idx_events_night_origin ON events (night_id, origin);

CREATE TABLE app_state (
  singleton_id             INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  current_playback_id      TEXT,
  current_item_id          TEXT REFERENCES items(item_id),
  play_intent              TEXT NOT NULL CHECK (play_intent IN ('playing', 'paused', 'idle')),
  manual_ownership         INTEGER NOT NULL DEFAULT 0 CHECK (manual_ownership IN (0, 1)),
  resume_position_ms       INTEGER NOT NULL DEFAULT 0 CHECK (resume_position_ms >= 0),
  last_successful_play_ms  INTEGER,
  updated_at_ms            INTEGER NOT NULL
);
```

### 双槽回滚与 Schema 迁移铁律（防回滚死循环）
1. **常规发版强制走“向后兼容（Expand-and-Contract）”迁移**：候选版发布前，必须用**真实 `last-good` 旧二进制**对迁移后的库验证日常读写（继续看、选片、配置读取、枚举与 JSON 解析）。UI 与 daemon 各自声明支持协议区间。
2. **破坏性迁移隔离试跑**：确需破坏性变更时，暂停写入 ➔ 取一致快照 ➔ 候选版在隔离快照库试跑烟测（期间 `/inbox` 返回 `503` 可重试错误，防止“已确认但回滚消失”）➔ 原子切换引用匹配代码槽与数据库代次的部署清单。**60 秒自动回滚只涵盖兼容库和未开放写入的候选库。**

---

## 4. 播放器引擎、HDMI 音频恢复、遥控器分流与大屏状态机

### 4.1 播放器：`PlayerAdapter` 抽象 + Electron 单 `<video>`
* Phase 1–2 统一使用 Electron 单 `<video>` 承载标准 `H.264/AAC MP4`，定义抽象接口 `PlayerAdapter`（`load(asset, positionMs, playbackId)`、`setPlayIntent`、`seek`、`onFirstFrame`、`onCheckpoint`、`onEnded`、`onError`）。
* **N100 交付实测门禁**：打包后真实 Electron 接电视播放 1080p60 高运动羽球样片 ≥ 1 小时，采集丢帧、长停顿、CPU 温度与余量（对照 VA-API 与软解、对照可预期后台负载；区分 60Hz 下 25/50fps 节奏与真实掉帧）。仅当 Chromium 在固定格式下仍持续掉帧或音频不可恢复时，才切 `mpv`（且采用**“mpv 正片全屏、Electron 阅读页分时接管”**，绝不做透明双窗 + `picom`）。
* **消黑闪**：换片、seek、输出重建期间用暖炭灰底或静态封面遮住 `<video>`，等待 `requestVideoFrameCallback` 有效首帧后再揭开（`loadedmetadata` 与 `play()` 均早于画面就绪）。

### 4.2 MStar 老电视 HDMI 热插拔音频恢复状态机
1. 监听 DRM 连接器与 PipeWire 事件后先做消抖；
2. 按物理设备路径 + connector + EDID 组合定位目标 HDMI Sink（不单靠公版名 `MStar Demo` 或动态数字 ID）；
3. **重验证完成前保持节目静音**（严禁声音漏到机身其他音频口或半夜爆音）；
4. 显式迁移并验证**当前活跃播放流**的连接（单靠 `wpctl set-default` 无法保证旧流已迁），失败则按当前 `playbackId` 的位置与播放意图做有限次输出重建；
5. 路由验证成功后，严格按进入前保存的用户音量、淡出进度或 PTT 静音原因恢复，绝不无脑拉满音量。

### 4.3 2.4G 遥控器 `evdev` 分流与大屏防穿层状态机
* **实测驱动硬件分流**（采购时先用 `evtest` 枚举所有 HID 节点，淘汰按下即发 `down+up` 的劣质遥控器；用精确 `VID/PID` `udev` 规则授权，不给整机 `input` 组）：
  * **首选硬件形态**：方向/OK 在常规键盘节点（走 X11 天然兼容官方网页），PTT 在独立 `consumer-control` 节点（由 daemon 独占捕获）；返回键短按在释放时提交，5 秒长按触发重启并吞掉后续释放；
  * 过滤 `EV_KEY` 值为 `2` 的长按重复事件；遇拔接收器、`SYN_DROPPED`、会话断开或录音超时立即中止采集并重新同步物理键状态。
* **前端纯 TS 有限状态机（`packages/domain`）**：
  * 焦点全部用**稳定业务 ID**（`itemId`、分支 `role`）与邻接表建模，顶层 modal 独占按键消费；所有副作用命令携带 `surfaceEpoch / playbackId / questionId` 防旧回调篡改新状态；
  * **双重防穿层屏障**：① 常规切层启用 `requireKeyUpBeforeAccept` 挡住切层前已按住的键；② **片尾超时自动续播额外启用 `1.5s` 单调时钟 `OK` 保护屏障**，彻底挡住第 13 秒的全新 `OK` 按下误暂停新片（手选入片仍保持即时响应）；
  * **外部窗口切回**：关闭外部音源 ➔ 激活本地全屏 ➔ 实测 X11 活动窗口与 Electron 焦点均已归位 ➔ 清空旧输入 ➔ 恢复播放。
* **启动验收与日常巡检分离**：新版本启动看门狗用已知本地样片核查前端挂载 + 合成导航 + 递增 `presentedFrames`/`mediaTime`（合成事件标 `synthetic_healthcheck` 绝不进偏好统计）；日常巡检按当前模式（播放/暂停/阅读页/音频节目）分别判定，因 HDMI 切换器可能保持 EDID/HPD，不将“关电视掉 HPD”当作唯一判停前提。

---

## 5. Mac 离线素材包规范与 N100 原子导入流水线

### 5.1 媒体卷目录布局与 `manifest.json` 合同
媒体卷挂载在独立分区 `/srv/tv-media/`（应用启动与导入前须校验 Linux 挂载点及预期 `.laodou-media-volume` 卷标识，未挂载或未绑定 `LAODOU_MEDIA_VOLUME_ID` 绝不写入根分区）：

```text
/srv/tv-media/
├── .laodou-media-volume            # {"volumeId":"laodou-n100-media-01"} 卷标识文件
├── .staging/                       # 0700 edge-daemon 同盘临时核验区
├── incoming/
│   └── launch-01/
│       ├── manifest.json
│       └── files/
│           └── <64位小写sha256>.mp4
└── objects/
    └── <64位小写sha256>.mp4
```

```json
{
  "manifestVersion": 1,
  "batchId": "launch-01",
  "profile": "tv-sdr-v1",
  "items": [
    {
      "sourceKey": "local-authorized",
      "externalKey": "waterways-s01e01",
      "series": "河道讲古",
      "title": "河水点解会转弯",
      "order": 10,
      "sha256": "<64位小写十六进制>",
      "bytes": 398742016,
      "durationMs": 1428200,
      "audio": {
        "integratedLufs": -16.1,
        "truePeakDbtp": -1.8,
        "lraLu": 8.4
      }
    }
  ]
}
```
*(约束：清单中严禁出现任意自由文件路径或外部 URL；所有统计值均取自最终交付 MP4。)*

### 5.2 Mac 端 `tools/media/prepare-media` 固定流水线
1. **视频标准化**：依赖 `ffmpeg` / `ffprobe` 及标准 `python3`（`fcntl` + `ctypes`，探测前预检）；仅接收已知逐行 SDR 素材（颜色标记缺失或有歧义默认拒收，仅在显式 `--assume-sdr-color bt709` 时放行）；显式映射单视频 + 单对白音轨，混源 SDR 执行精确 `colorspace=all=bt709` 像素转换，不放大偶数缩放到 `≤ 1920×1080`，超过 60fps 压回 60fps，输出 `H.264 8-bit yuv420p`（`1080p30` 及以下 Level `4.1`、`1080p60` Level `4.2`）、方形像素、加 `-movflags +faststart`。
2. **两遍响度归一化**：两遍采用完全一致的音轨与立体声下混；Pass 1 `loudnorm` 取测量 JSON，Pass 2 传入 `measured_I / LRA / TP / thresh / offset`，目标 `I=-16`、起始 `TP=-2`（超峰按阶梯 `-2.5 / -3.0 / -3.5 dBTP` 重试），输出 `AAC-LC 2ch 48kHz`；记录是否回退到 dynamic 模式，明显动态压缩素材在 `stderr` 标出 `[REVIEW RECOMMENDED]` 人工抽听。
3. **最终解码复测与防覆盖原子发布**：对产出 MP4 完整解码复测，`integratedLufs` 需落入 `-16 ± 1 LU`，**硬门槛 `True Peak ≤ -1.5 dBTP`**；永久排他锁 `.prepare-<batchId>.lock` 以 `O_RDONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK` + `S_ISREG` 持内核 `flock`；拒绝覆盖已存在的目标批次目录；在先清理 `.tmp-*` 临时目录后通过 `renamex_np`（macOS）/ `renameat2`（Linux）单次原子拒绝覆盖发布，并写出 `manifest.json`。

### 5.3 N100 端 `edge-admin import <batchId>` 原子发布
* 通过 CLI（`node apps/edge-daemon/dist/cli/edge-admin.js import <batchId>`，先通过 `authorize-source` 登记 `offline_authorized` 来源）将导入请求经 `admin.sock` 交由运行中的 `edge-daemon` 执行：验挂载卷与 `.laodou-media-volume` ➔ 验清单 schema 与 `sourceKey` 授权状态（仅 `offline_authorized`）➔ 校验普通文件、大小、SHA-256 与媒体编码参数；
* 整批全部通过后，在**同一文件系统**原子改名发布至 `objects/<sha256>.mp4` 并 `fsync` 文件及目录 ➔ 最后在**单个短 SQLite 事务**内提交全批 `items`；
* 任一文件损坏则整批不可见；同 `(sourceKey, externalKey)` 且同哈希重复导入幂等成功，同键不同内容报冲突拒绝覆盖。

---

## 6. 粤语语音流式链路与验证合同（Phase 3 启用）

* **明确离线与在线边界**：
  * **断网时**：仅**「免开口一键追问胶囊」**（自带本地 `card_id` 与预生成粤语音频）可 100% 离线秒答；
  * **在线按住 PTT 时**：按下瞬间静音暂停本机并打开明确选定的遥控器麦克风（音频仅留有界内存，设最长时长上限），流式送 `Fun-ASR`；松键停录并排空已采音频。
* **从 `PTT_UP` 起算的两档时延预算**：
  * **`≤ 2.5s`（本地概念卡命中）**：按节目、时间轴、实体别名与提问意图路由——静态概念问句（*“ASML 系乜”*）直出已审文字与本地音频；时效问句（*“ASML 今日有咩新限制”*）强制绕过概念卡走 L3；
  * **`≤ 8.0s`（L3 联网取证，首句实质解答起播）**：预算分配为识别收尾 `1.0s` + 取证 `3.0s` + 事实组装核验 `1.2s` + 首句 `CosyVoice`（如 `cosyvoice-v2` `longanyue`）合成起播 `1.8s` + `1.0s` 抖动余量。**禁止先播“我帮你查吓”掩盖首句延迟**；
  * **8 秒超时兜底**：立即封杀该 `questionId` 的检索、生成与音频队列，仅呈已核实层或播本地固定音频「呢条暂时查唔实」，并核对 `playbackId` 恢复原片。
* **按句核验与流式播报**：离线生成与在线问答共享句子级合同——每句绑定来源/日期/适用条件，校验人名、数字、单位、否定词、条件词通过后才送 TTS 合成入有界 PCM 队列（缓存键含审核文本、规则版本、音色、模型、语速与音频处理版本）；`Back` / 新 PTT / 换片同步清空旧队列。

---

## 7. Monorepo 目录结构与 5 条自动化防写崩契约（`pnpm check`）

### 7.1 `pnpm workspaces` 精确目录结构
```text
pnpm-workspace.yaml
pnpm-lock.yaml
package.json                       # 固定 Node >=22 + pnpm，根目录 pnpm check 一键验收
tsconfig.base.json
tsconfig.tests.json
vitest.config.ts
scripts/
├── check-deps.mjs                 # 依赖边界检查脚本（pnpm check:deps）
└── verify-real-media.mjs          # raw/xinwen-lianbo/ 真实广电样片 E2E 实测脚本

apps/
├── edge-daemon/                   # [Phase 1 + Phase 2 已实现] 独占 better-sqlite3，不装 Electron
│   ├── src/{cli,db,http,import,platform,playout,rpc}/
│   └── migrations/                # 数据库迁移目录 (001_init.sql, 002_phase2_admin_and_campaigns.sql)
├── tv-kiosk/                      # [Phase 1 + Phase 2 已实现] Electron 沙箱壳，不导入 Node/Debian 代码到 renderer
│   ├── scripts/build.mjs
│   └── src/{main,preload,renderer}/
└── admin-web/                     # [Phase 2.4 已实现] 3-Tab 后台响应式 PWA 静态产物

packages/
├── contracts/                     # [Phase 1 + Phase 2 已实现] RPC、snapshot、manifest 与 Phase 2 运行时 schema/TS 类型
└── domain/                        # [Phase 1 + Phase 2 已实现] 纯 TS 状态机 reducer、营业夜、强意图统计、专题日历（零 I/O）

tools/
└── media/                         # [Phase 1 已实现] @laodou/prepare-media 离线 FFmpeg 标准化与打包工具

tests/
└── contracts/                     # [Phase 1 + Phase 2 已实现] 契约 1–5、日常边界、切片 4 部署及 Phase 2.1–2.5 全链路测试

deploy/debian/                     # [Phase 1 已实现] Debian 13 部署说明、systemd 用户单元与 Openbox 脚本
├── README.md
├── systemd/user/                  # edge-daemon.service / tv-kiosk.service / tv-session.target
└── session/                       # kiosk-xsession.sh / openbox-autostart.sh
```
*依赖规则*：仅允许 `apps/*`、`tools/*` 依赖 `packages/*`，`domain` 可依赖 `contracts`；内部依赖用 `workspace:*`；`preload` 单独打包为 `preload.cjs`；Mac 本机 Node 构建原生模块供开发测试，Debian 交付物在 Linux x64 构建，严禁直接拷 Mac 的 `node_modules` 上机。

### 7.2 自动化防写崩契约与当前验证结果（`pnpm check` 全绿：13 文件 / 52 用例，含 1 条本地 `raw/` 条件回归）

| 契约 / 回归文件 | 测试载体 | 必须断言的硬结果与当前状态 |
| :--- | :--- | :--- |
| **Contracts Schema** ([contracts.test.ts](../packages/contracts/src/contracts.test.ts)) | Vitest 单元测试 | **[7/7 通过]** 校验 RPC / manifest / snapshot 运行时 schema、边界值与 `MAX_NDJSON_LINE_BYTES + 1` 超长帧拒收。 |
| **契约 1：输入屏障与诚实统计** ([contract-1](../tests/contracts/contract-1-barrier-and-telemetry.test.ts)) | 假时钟 + `packages/domain` 生产状态机 | **[10/10 通过]** 第 11s 聚焦分支、第 12s 超时续播、**第 13s 全新 `OK` 被 1.5s 屏障吞掉**，屏障结束后新按键生效；合成健康检查与自动轮播跑满 6 小时，强意图计数严格为 `0`。 |
| **契约 2：RPC 断线与耐久幂等** ([contract-2](../tests/contracts/contract-2-rpc-idempotency.test.ts)) | 真实 Unix Socket + 临时 SQLite | **[3/3 通过]** `select` 提交后丢弃 ACK 并 `SIGKILL` daemon，重发同一 `commandId` 仅产生一次选择；喂旧 `playbackId` 的 `ended` 事件，当前节目不动。 |
| **契约 3：素材导入原子性** ([contract-3](../tests/contracts/contract-3-atomic-import.test.ts)) | 生产导入入口 + 小 MP4 夹具 | **[2/2 通过]** 损坏批次中任一文件，全批不可见；注入改名后、SQLite 提交前的崩溃，重跑只发布一次；同键不同内容报冲突；`admin.sock` 授权/撤权/备份验证通过。 |
| **契约 4：真 Electron 媒体与恢复** ([contract-4](../tests/contracts/contract-4-electron-media-and-recovery.test.ts)) | Mac Electron Runner + 短 MP4 | **[2/2 通过]** 通过正式 `app://kiosk/media/<sha256>` 加载并验证 Range 200/206/416/HEAD、RVFC 首帧揭幕与临近片尾 seek；停掉 daemon 后仍能 seek 并继续播；重启 Kiosk 从刚落盘检查点续播同一节目。 |
| **契约 5：兼容迁移与回滚门禁** ([contract-5](../tests/contracts/contract-5-migrations-and-rollback.test.ts)) | 磁盘旧库夹具 + 生产 v2 迁移 | **[2/2 通过]** 从 v1 旧库升级生产 v2 并写入收件箱/配置/专题数据后，用 v1 `last-good` 读写删清理路径不崩；遇不支持或失配的 `schema_meta` 明确报错退出；在线备份隔离验证通过。 |
| **切片 4：素材工具与 Debian 会话** ([slice-4](../tests/contracts/slice-4-prepare-media-and-deploy.test.ts)) | 真 FFmpeg + `bash -n` + 仿真 X11/Openbox/systemd | **[4/4 通过]** 混源 SDR 像素 BT.709 转换、`1080p60` Level 4.2、`-16 LUFS`/`True Peak` 复测、锁防截断/防符号链接、清理失败不漏锁、`renamex_np` 防空目录竞争及状态化 `systemctl restart` 会话交接回归（注：N100 实体硬件/真实 `systemd --user` 待真机现场验收）。 |
| **Phase 1 日常边界场景** ([everyday](../tests/contracts/phase1-everyday-scenarios.test.ts)) | `edge-daemon` + `domain` + 双 CLI 子进程 | **[4/4 通过]** 空库冷启动与首批导入自动起播、`checkpoint` 越界钳位/暂停语义/`resume` vs `fromStart`/片尾环绕清进度、`prepare-media --plan` 多片 CLI 批次及 `edge-admin` 全链路与越界备份拒收。 |
| **Phase 2.1：Schema v2 与专题排期** ([phase2-foundation](../tests/contracts/phase2-foundation-schema-and-campaigns.test.ts)) | `openDatabase` v2 + `Phase2Repository` + `domain` | **[5/5 通过]** Migration 002 约束与删片 `ON DELETE SET NULL`、收件箱幂等/冲突、配置 Diff 与追加写回滚、专题乐观锁/主打窗防撞期/Scheme A 零统计、`19:30` 与跨午夜营业夜计算。 |
| **Phase 2.2：回环后台 API 与 Bearer 认证** ([phase2-http](../tests/contracts/phase2-admin-http-api-and-auth.test.ts)) | `127.0.0.1` HTTP + `startEdgeDaemon` | **[3/3 通过]** 仅允许回环绑定且强制有效 Bearer（无 Bearer、伪造 `Tailscale-User-Login` 或非法 `Host` 均拒绝）、全接口 CRUD 与 `400/401/403/405/409/413/415` 防御（`Tailscale Serve` 身份透传留作可信代理单独联调项）。 |
| **Phase 2.3：外源断点投递与专题预检** ([phase2-delivery](../tests/contracts/phase2-delivery-and-preflight.test.ts)) | 真 FFmpeg + `127.0.0.1` HTTP + `DeliveryIngestor` | **[5/5 通过]** 外源 MP4 分块断点续传（含错位 409 `expectedOffset`）、SHA-256/`ffprobe`/响度（`-16 LUFS`/`<= -1.5 dBTP`）核验、85% 容量红线 507 拒收、原子入库并回链收件箱、专题发布前预检，以及 `raw/xinwen-lianbo/` 5 秒真实样片回归（无目录时自动跳过该条）。 |
| **Phase 2.4：3-Tab 后台 PWA 与同源托管** ([phase2-web](../tests/contracts/phase2-admin-web-pwa.test.ts)) | `127.0.0.1` 静态托管 + `AdminApiClient` | **[2/2 通过]** 同源托管 `apps/admin-web/dist`（严格 CSP / 防路径穿越 / API 保持 401 Bearer 边界）、三态插件矩阵与 `AdminApiClient` 全量 3-Tab 链路实测。 |
| **Phase 2.5：大屏专题卡与动态配额** ([phase2-kiosk-campaign](../tests/contracts/phase2-kiosk-campaign-shelf.test.ts)) | `domain` 状态机 + `startEdgeDaemon` + `control.sock` | **[3/3 通过]** 「今晚专题」不抢初始焦点且 `19:30` 不强刷已打开片架、坏集/未上线集保留集号不自动顶替下集，以及 `control.sock` 实时推送 `3+1+1+1` / `3+2+1+0` 配额与配置回滚。 |
