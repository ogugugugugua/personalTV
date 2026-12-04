# 客厅电视认知唤醒改造项目（老豆私人内参台）

面向 58 岁广东准退休父亲的**反算法、破茧房、零压迫感、可稳健演进的客厅电视系统**。开机即出声陪伴、给父亲看得懂且不凑数的思考岔路；且即使私人台整机拔电损坏，爸妈按一下物理切换器依然能坐在沙发上正常看原来的广东珠江台与央视。

---

## 📚 唯一权威基线文档（Single Source of Truth）

所有设计已收拢完毕，后续 AI 辅助开发与硬件交付请**严格且仅遵循**以下四份基线文档：

1. **[系统全景架构与 MVP 交付规格书（v3.0 统一版）](./docs/architecture-and-mvp.md)** *(主架构与产品基线)*
   * **五大底层公理**：开机即播、诚实观测（空屋播满 6 小时 = 0 偏好加分、废除单人黑盒 Bandit）、尊严与反监控边界（首版关回执与行为周报、推荐卡只附本人真字/录音）、可见机制同构桥 + 取消“正反必配”、单 HDMI 口物理隔离绝不拿原盒当人质
   * **硬件接线与 180 天免上门自愈**：单 HDMI 两阶段切换器接线、分期采购 BOM（`N100 16G+1TB`、关自动抢占切换器、2.4G 遥控器插 USB 2.0 避干扰）、Debian Kiosk、MStar HDMI 重握手音频迁移、SSD 独立媒体卷原子发布与双槽“真画面”回滚看门狗
   * **大屏规范与内容供给**：1.5 米近距分时占屏像素规格、模态键位防穿层合同、轻量化金字塔首发（2～3 套系列 8–12 集 + 3–5 熟源 + RTHK 原生粤语伴听）、`speech_cpm_review_threshold: 245` 人工抽听、Grok 手机总编雷达 + 国内按量 API（~¥18.5/月）、免开口追问胶囊 + 粤语半双工 PTT 两步三层举证
   * **路线图与验收**：分阶段里程碑（首周 10 次切源 + 拔电双人逃生验收）与发版前 5 条硬红线测试
2. **[工程实现规格书（v1.0）](./docs/tech-implementation-spec.md)** *(编码与系统合同)*
   * **双 `systemd --user` 进程边界**：同属 `kiosk` 用户且启用 `linger`，拆分 `edge-daemon.service`（Node 22 + `better-sqlite3`）与 `tv-kiosk.service`（极薄 Electron 沙箱壳），杀 daemon 不断播、杀 Kiosk `≤ 1.5s` 重启续播
   * **极简 IPC 与流式读盘**：私有 Unix Socket NDJSON（仅 `attach` / `select` / `report` 3 方法 + `snapshot` 推送）+ `app://kiosk/media/<sha256>` Range 流式读盘
   * **Phase 1 五表 DDL & 兼容迁移**：先落 `sources`、`items`、`play_progress`、`events`、`app_state` 5 张表（Migration 001 + `WAL/FULL`），向后兼容迁移保 `last-good` 不循环崩溃
   * **素材包 & 自动化防写崩**：Mac 端 `prepare-media` 生成 `manifest.json` + N100 原子导入、遥控器 `evdev` 分流、片尾 `1.5s` 单调时钟 `OK` 屏障、`pnpm` Monorepo 结构与 Mac CI 可秒跑的 5 条自动化契约测试（`pnpm check`）
3. **[客厅显示设备（电视）硬件规格与老花眼人因约束](./docs/display-spec.md)** *(UI/音视频硬约束)*
   * 52 寸 `MStar Demo` 老电视实测锁定：机身**仅 1 个 HDMI 口**，永久锁定 `1920 × 1080 @ 60Hz` 原生 1x 点对点、`8-bit SDR (bt709)`
   * 1.5 米近距（42° 视场角）+ 老花眼规范：四周 `6%` 安全边距（`115px / 65px`）、暖炭灰防眩光（`#141820` / `#EEECE6`）、正文 `30–34px`（禁 `<24px`）、单栏纯文字锁定 `24em–26em`（稳定 `18–26` 字居中，图文并排 `≤ 1250px`）、克制淡入淡出防晕动
   * 音频防爆音标准：`FFmpeg loudnorm` 双遍处理目标 `-16 LUFS-I`（编码余量 `-2 dBTP`），交付解码复测 `True Peak ≤ -1.5 dBTP`
4. **[后台管理系统、迷你专题周与外源投递设计规范](./docs/02-admin-console-spec.md)** *(配套后台与专题周规格)*
   * **零胶水 3-Tab 单体工作台**：`Vite + React + Tailwind` 静态构建由 `edge-daemon` 同源托管，经 `Tailscale Serve` 私网直供（白天 iPhone 30 秒审卡/审批/撤片，晚上电脑 20 分钟编排专题周与调参），取消独立 VPS 与行为监控大屏
   * **最严反监控（方案 A 定稿）**：后台完全不展示整套或单集专题的点击/观看统计摘要，仅保留「子领域毕业复核办理项」；策略变更 100%「AI 提议 + 人工审批」，提供结构化开关矩阵（配置态 vs 生效态 vs 显式关闭）与一键回滚
   * **迷你专题周（Mini-Series）与 Phase 2 增量**：3～5 集短连载 + 电脑外源 MP4 `Tailscale` 断点投递，SQLite 仅加法新增 `campaign_revisions` 与 `campaign_episodes` 两张表并严格验证 `last-good` 兼容

*(历史归档占位：`docs/00-early-brainstorm-virtual-live.md` 与 `docs/01-system-architecture-and-roadmap.md` 保留原始背景并已加顶部当前文档入口，均不再作为工程开发依据。)*

---

## 📦 当前项目进度（Phase 1 与 Phase 2 切片 2.1–2.5 软件已实现，待 N100 真机与可信代理联调）

Phase 1 全 4 切片与 Phase 2 切片 2.1–2.5 已实现并通过本地 `pnpm check`（含真实 Unix Socket / SQLite / 127.0.0.1 Bearer HTTP / 3-Tab PWA 同源托管 / 外源分块投递与响度复测 / 大屏「今晚专题」直入卡与动态配额 / Electron / FFmpeg / bash 会话脚本验证）：

| 模块 / 目录 | 当前状态 | 说明 |
| :--- | :--- | :--- |
| [packages/contracts](./packages/contracts/src/index.ts) | 已实现 | `Manifest` / `Snapshot` / 3 方法 NDJSON RPC (`attach` / `select` / `report`) 与 Phase 2 配置/收件箱/外源投递/专题修订 schema |
| [packages/domain](./packages/domain/src/index.ts) | 已实现 | 纯 TS 状态机、`1.5s` 单调时钟 `OK` 屏障、`Asia/Shanghai` 营业夜时钟、诚实强意图统计与专题日历发行计算 |
| [apps/edge-daemon](./apps/edge-daemon/src/main.ts) | 已实现 | Node 22 常驻服务：`better-sqlite3` Migration 001 + 002、`control.sock` / `admin.sock`、回环后台 HTTP API + 同源静态 PWA 托管（API 统一 Bearer 认证）、断点外源投递 + 85% 容量护栏 + FFprobe/Loudnorm 入库、批次原子导入、卷挂点卫士、`edge-admin` CLI |
| [apps/admin-web](./apps/admin-web/src/app.ts) | 已实现 | 3-Tab 响应式客厅编审 PWA（`待办与投喂` / `片库与专题` / `系统设置`、`sessionStorage` Bearer 解锁、乐观锁、字段 Diff 与三态插件矩阵；零 `innerHTML`） |
| [apps/tv-kiosk](./apps/tv-kiosk/src/main/main.ts) | 已实现 | Electron 沙箱壳（`sandbox: true`、`contextIsolation: true`）、`app://kiosk/media/<sha256>` Range 流式读盘、1080p 暖暗色 4 动作 UI、防黑闪 RVFC 揭幕，以及「今晚专题」直入卡、`3+1+1+1`/`3+2+1+0` 动态配额、已打开片架防强刷与坏集留号兜底 |
| [tools/media](./tools/media/README.md) | 已实现 | `@laodou/prepare-media` 离线转码与打包 CLI（混源 SDR BT.709 色彩转换、双遍 `loudnorm` + 解码复测、内核排他锁与原子拒绝覆盖提交） |
| [deploy/debian](./deploy/debian/README.md) | 已实现 | `edge-daemon.service` / `tv-session.target` / `tv-kiosk.service` 单元，以及 `~/.xsession` + Openbox 启动与 `flock` 会话令牌交接脚本 |
| [scripts/check-deps.mjs](./scripts/check-deps.mjs) | 已实现 | 依赖方向门禁（确保 `renderer` 不引入 Node/Debian 代码、`better-sqlite3` 仅留在 `edge-daemon`） |

---

## 🛠️ 常用开发与验收命令

```bash
# 安装依赖（Mac 本地运行构建与测试；Debian N100 须在目标 Linux x64 本机重装原生依赖）
pnpm install

# 全量静态检查 + 构建 + 依赖边界校验 + 全套自动化契约测试
pnpm check

# 若本地存在 raw/xinwen-lianbo/ 真实样片，执行全量转码 + 断点投递 + 专题排期实测（需先 pnpm build）
pnpm verify:real-media

# 离线 SDR 素材转码与 manifest 打包工具（需先完成 pnpm build）
./tools/media/prepare-media --help

# edge-daemon 管理 CLI（默认连 $XDG_RUNTIME_DIR/laodou-tv/admin.sock，可用 LAODOU_ADMIN_SOCKET 覆盖）
node apps/edge-daemon/dist/cli/edge-admin.js authorize-source <sourceKey> <displayName> <licenseState> <permissionNote>
node apps/edge-daemon/dist/cli/edge-admin.js import <batchId>
node apps/edge-daemon/dist/cli/edge-admin.js backup <destPath>
```

---

## ✅ 已验证的自动化测试（Mac 本地 `pnpm check` 全绿：13 文件 / 52 用例，含 1 条本地 `raw/` 条件回归）

| 测试文件 | 用例数 | 实际覆盖的真实行为 |
| :--- | :---: | :--- |
| [contracts.test.ts](./packages/contracts/src/contracts.test.ts) | 7 | RPC / manifest schema、越界数字、合法字符及 `MAX_NDJSON_LINE_BYTES + 1` 帧拒收 |
| [contract-1-barrier-and-telemetry.test.ts](./tests/contracts/contract-1-barrier-and-telemetry.test.ts) | 10 | 第 11s 聚焦 / 第 12s 续播 / 第 13s `OK` 1.5s 单调时钟屏障吞键、手选直入即时响应、6h 空屋与合成探针 = 0 偏好加分、跨零点营业夜合并 |
| [contract-2-rpc-idempotency.test.ts](./tests/contracts/contract-2-rpc-idempotency.test.ts) | 3 | 真实 Unix Socket + SQLite：`select` 后 `SIGKILL` 恢复原凭据幂等、旧 `playbackId` 拒绝推进、超长 NDJSON 帧防御 |
| [contract-3-atomic-import.test.ts](./tests/contracts/contract-3-atomic-import.test.ts) | 2 | 坏批整批不可见、改名后/落库前崩溃重跑原子幂等、同键异哈希冲突拒收、`admin.sock` 授权/撤权/在线备份 |
| [contract-4-electron-media-and-recovery.test.ts](./tests/contracts/contract-4-electron-media-and-recovery.test.ts) | 2 | 真 Electron 沙箱加载 `app://kiosk/media/<sha256>` Range 200/206/416/HEAD、RVFC 首帧揭幕、断 daemon 离线 seek/续播、重连与崩溃断点续播 |
| [contract-5-migrations-and-rollback.test.ts](./tests/contracts/contract-5-migrations-and-rollback.test.ts) | 2 | 生产 v2 加法迁移后填充数据再切回 v1 `last-good` 读写删兼容、失败回滚、高版本/`schema_meta` 失配拒启动、热库备份隔离 |
| [slice-4-prepare-media-and-deploy.test.ts](./tests/contracts/slice-4-prepare-media-and-deploy.test.ts) | 4 | 真 FFmpeg 混源 SDR 像素转换、`1080p60` Level 4.2、`-16 LUFS`/`True Peak` 复测、锁防截断/防符号链接、`renamex_np` 防空目录竞争，及 X11/Openbox/状态化 systemd 交接仿真 |
| [phase1-everyday-scenarios.test.ts](./tests/contracts/phase1-everyday-scenarios.test.ts) | 4 | 空库冷启动 + 首包导入自动起播、`checkpoint` 越界钳位/暂停不刷新播放时间/`resume` vs `fromStart`/片尾环绕清进度、`prepare-media --plan` 多片 CLI 批次、`edge-admin` 子进程全链路与防越界备份 |
| [phase2-foundation-schema-and-campaigns.test.ts](./tests/contracts/phase2-foundation-schema-and-campaigns.test.ts) | 5 | Migration 002 约束与 `ON DELETE SET NULL`、收件箱幂等/冲突、配置 Diff 与追加写回滚、专题编辑乐观锁/主打窗防撞期/Scheme A 零统计、19:30 日历发行与跨午夜延续 |
| [phase2-admin-http-api-and-auth.test.ts](./tests/contracts/phase2-admin-http-api-and-auth.test.ts) | 3 | `127.0.0.1` 回环后台 HTTP 仅认有效 Bearer（拒绝无 Bearer/伪造 `Tailscale-User-Login`/错误 `Host`）、收件箱/配置/专题排期 CRUD 与 400/405/413/415 防御 |
| [phase2-delivery-and-preflight.test.ts](./tests/contracts/phase2-delivery-and-preflight.test.ts) | 5 | 回环外源 MP4 分块断点续传（含错位 409 `expectedOffset`）、真 FFmpeg/Loudnorm（`-16 LUFS`/`<= -1.5 dBTP`）核验、85% 容量红线（507）、原子入库并回链收件箱、专题发布预检，以及 `raw/xinwen-lianbo/` 5 秒真实样片回归（无目录时自动跳过该条） |
| [phase2-admin-web-pwa.test.ts](./tests/contracts/phase2-admin-web-pwa.test.ts) | 2 | 同源静态 PWA 托管（严格 CSP / 防路径穿越 / 保持 API 401 Bearer 边界）、三态插件矩阵视图模型，以及 `AdminApiClient` 端到端 3-Tab 全操作 |
| [phase2-kiosk-campaign-shelf.test.ts](./tests/contracts/phase2-kiosk-campaign-shelf.test.ts) | 3 | 大屏「今晚专题」直入卡不抢初始焦点、`19:30` 不强刷已打开片架、坏集/未上线集保留集号拒绝顶替下集，以及 `control.sock` 实时 `3+1+1+1` / `3+2+1+0` 配额与开关回滚推送 |

---

## 📋 待完成事项

1. **N100 + 客厅真机验收（Phase 1 & Phase 2 硬件与现场门禁）**：
   * **硬件与物理退路**：采购阶段一清单（N100 16GB/1TB 确认来电自启 + 手动 2 进 1 出 HDMI 切换器 + 2.4G 学习语音遥控器 + 可选 MS2130），完成双人 10 次切源与拔电独立逃生，以及 MS2130 直播源 HDCP / `evtest` 摸底。
   * **Debian 13 真机部署与首批素材**：在 N100 Linux x64 运行 `pnpm install && pnpm build`（编译 `better-sqlite3`），挂载 `/srv/tv-media`、安装 [deploy/debian](./deploy/debian/README.md) 单元与 `~/.xsession`，实测 `intel_gpu_top` 1 小时 1080p60 硬解、`1.5m` 光学/字号/响度对齐、8–12 集离线样片导入，以及 3 集专题周真机 5 项验收。
2. **Phase 2 实机联调与运维补强项**：
   * **可信代理身份联调（独立项）**：在 N100 建立 `Tailscale Serve` 可信反向代理边界与校验后再接入身份透传；未联调前纯 TCP 回环端口统一仅接受 Bearer Token。
   * **异地运维防呆闭环**：落地双轨健康告警（外部探针报设备失联 vs 本机报异常）、媒体卷超水位淘汰策略与每周异地极简 JSON 清单备份包（仅含片源/专题/配置，零日志/凭据）。
3. **Phase 3 待实现软件功能**：
   * **专题深度互动**：片尾已发行下集钩子（「接住睇第 2 集」，严守手选 + 25m 窗 + 无初始焦点）、纵向 `900px` 三节点举证逻辑卡、`↓` 侧边栏可选 15s 粤语前情，以及后台 1080p 真实渲染截图预览（叠 6% 安全区参考线）。
   * **粤语参谋与编审减负**：免开口一键追问 `glossary` 胶囊、按住说话粤语半双工 PTT（L1/L2 `≤2.5s`、L3 `≤8s` + 8s 硬熔断）、月度 API 预算运行时账本硬熔断、子领域毕业复核与 AI 策略建议审批。
   * **Linux 自愈底座**：MStar HDMI 热插拔 PipeWire 音频流迁移、2.4G 遥控器 `evdev` 5 秒长按 `Back` 强制逃生重拉、独立媒体卷水位淘汰与 `releases/<version>` + `last-good` 双槽外部看门狗。
4. **Phase 4 按需演进**：
   * 征得爸妈同意后启用 1 套专题「`19:30–21:00` 方案 B 软档期被动顺播」（加法 `campaign_soft_slot_claims` 防重启补播 + 电视端独立可关）、阶段二融合采集与红外发射、`60h` 压舱底基石库扩充与 `23:00` 守夜模式。
