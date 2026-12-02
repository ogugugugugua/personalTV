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

*(历史归档占位：`docs/00-early-brainstorm-virtual-live.md` 与 `docs/01-system-architecture-and-roadmap.md` 均已合并归档，不再作为开发依据。)*

---

## 🚀 当前行动起点（Phase 1）

1. **今天立即下单（阶段一必买）**：静音 `N100 / 16GB / 1TB NVMe` Mini PC（核实整机 BIOS 来电自启）+ 手动 2 进 1 出 HDMI 切换器（可关自动抢占 + 独立供电）+ 2.4G USB 接收器红外学习语音遥控器（配 USB 2.0 短延长线避干扰）；可顺手同单买 `MS2130` 采集卡作 HDCP 摸底测试。
2. **首版代码目标**：按 [tech-implementation-spec.md](./docs/tech-implementation-spec.md) 搭建 `pnpm` Monorepo（`edge-daemon` + `tv-kiosk` + `contracts` + `domain` + `tools/media`）与 5 条自动化契约测试，先跑通 **4 个极简核心动作（开机即播/进片单、选片播放、返回、继续看）**，拷入首批 8–12 集 `H.264/AAC SDR` 授权样片完成首周客厅真机验收。
