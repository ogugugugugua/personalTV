# Debian 13 (N100) 部署说明（Phase 1 + Phase 2）

目标主机运行单登录图形用户 `kiosk` + 双独立 `systemd --user` 单元，实现与 X11 解耦的持久化后台服务以及崩溃后热恢复的前端播放壳。

相关文档：[根目录 README](../../README.md) · [工程实现规格 §1](../../docs/tech-implementation-spec.md) · [离线素材准备说明](../../tools/media/README.md)

---

## 1. 一次准备目录、源码构建与媒体卷标识（root）

必须先确认独立媒体分区已挂载在 `/srv/tv-media`（挂失败即中止，严禁写入根分区），并按 `edge-daemon` 权限要求建齐 `incoming`、`objects` 与 `.staging`：

```bash
bash -euo pipefail -c '
  mountpoint -q /srv/tv-media
  id -u kiosk >/dev/null 2>&1 || useradd -m -s /bin/bash kiosk
  install -d -o kiosk -g kiosk -m 0750 /var/lib/laodou-tv /var/lib/laodou-tv/backups
  install -d -o kiosk -g kiosk -m 0755 /srv/tv-media/incoming /srv/tv-media/objects
  install -d -o kiosk -g kiosk -m 0700 /srv/tv-media/.staging
  loginctl enable-linger kiosk
'
```

写入与 `edge-daemon` 一致的预期卷标识文件 `.laodou-media-volume`，并与 `~/.config/laodou-tv/env` 对齐：

```bash
echo '{"volumeId":"laodou-n100-media-01"}' > /srv/tv-media/.laodou-media-volume
chown kiosk:kiosk /srv/tv-media/.laodou-media-volume
```

将仓库置于 `/opt/laodou-tv` 后，必须在目标 Linux x64 主机本机安装依赖并构建：

```bash
cd /opt/laodou-tv
pnpm install --frozen-lockfile
pnpm build
```

> 严禁直接从 Mac 拷贝 `node_modules/` 到 Debian x64 主机；必须在目标架构安装依赖并执行 `pnpm build`（编译 `better-sqlite3` 原生绑定与 Electron Linux 运行时）。

### 运行时系统前置依赖（`apt`）

* Node.js 22+、`pnpm`、`python3`（`openbox-autostart.sh` / `kiosk-xsession.sh` 在缺失 `flock` 时回退及离线素材工具 `prepare-media` 的 `fcntl`/`ctypes` 实现）
* `ffmpeg` / `ffprobe`、`openbox`、`xorg`、`x11-xserver-utils`（`xrandr` / `xset` / `xdpyinfo`）、`unclutter`、`util-linux`（`flock`）

---

## 2. 安装 `systemd --user` 与 Debian X11 / Openbox 会话入口（kiosk）

Debian `openbox-session` 使用 `~/.xsession` 作为图形会话生命周期入口（`~/.config/openbox/autostart` 在图形会话启动后异步触发）：

```bash
mkdir -p ~/.config/systemd/user ~/.config/openbox ~/.config/laodou-tv
cp /opt/laodou-tv/deploy/debian/systemd/user/edge-daemon.service ~/.config/systemd/user/
cp /opt/laodou-tv/deploy/debian/systemd/user/tv-session.target ~/.config/systemd/user/
cp /opt/laodou-tv/deploy/debian/systemd/user/tv-kiosk.service ~/.config/systemd/user/
cp /opt/laodou-tv/deploy/debian/session/kiosk-xsession.sh ~/.xsession
cp /opt/laodou-tv/deploy/debian/session/openbox-autostart.sh ~/.config/openbox/autostart
chmod +x ~/.xsession ~/.config/openbox/autostart

cat > ~/.config/laodou-tv/env << 'EOF'
LAODOU_MEDIA_VOLUME_ID=laodou-n100-media-01
# 若自动选择首个 HDMI* 口不符需求，可显式指定，例如 LAODOU_HDMI_OUTPUT=HDMI-1
# Phase 2 可选：启用回环管理 HTTP 与同源 3-Tab PWA（未联调 Tailscale Serve 可信代理前强制使用 Bearer）
# LAODOU_ADMIN_HTTP_PORT=8787
# LAODOU_ADMIN_TOKEN=请替换为高强度随机令牌
# LAODOU_ADMIN_WEB_DIR=/opt/laodou-tv/apps/admin-web/dist
EOF

systemctl --user daemon-reload
systemctl --user enable --now edge-daemon.service
systemctl --user enable tv-kiosk.service
```

---

## 3. 首批素材导入与日常管理命令（`edge-admin`）

Mac 端用 [tools/media/README.md](../../tools/media/README.md) 生成批次目录后拷贝至 `/srv/tv-media/incoming/<batchId>/`，再在 N100 执行（`edge-daemon.service` 默认监听 `$XDG_RUNTIME_DIR/laodou-tv/admin.sock`）：

```bash
# 1) 登记/授权本地片源（仅 offline_authorized 允许导入）
node /opt/laodou-tv/apps/edge-daemon/dist/cli/edge-admin.js \
  authorize-source local-authorized "本地授权片库" offline_authorized "Phase 1 现场拷贝"

# 2) 原子校验并导入批次至 /srv/tv-media/objects/ 与 SQLite
node /opt/laodou-tv/apps/edge-daemon/dist/cli/edge-admin.js import launch-01

# 3) 在线安全备份 SQLite（必须落在备份目录内，默认 /var/lib/laodou-tv/backups）
node /opt/laodou-tv/apps/edge-daemon/dist/cli/edge-admin.js backup /var/lib/laodou-tv/backups/laodou-backup.sqlite
```

---

## 4. 隔离边界与会话交接说明

* `edge-daemon.service` 挂在 `default.target`（配合 `linger` 随开机自启，不依赖 `DISPLAY` 或 Xorg），不设任何 `PartOf=tv-session.target` 或 `BindsTo=tv-kiosk.service`；其 `UMask=0077` 保护私有控制 Socket。
* `tv-kiosk.service` 仅 `Wants=edge-daemon.service`（不使用 `Requires=` 或 `BindsTo=`），配置 `Restart=always` / `RestartSec=0.3` / `ELECTRON_OZONE_PLATFORM_HINT=x11`，保证重启 `edge-daemon` 时大屏视频不断播。
* `openbox-autostart.sh` 先探测 X11 就绪、校验**所选目标 HDMI 输出口**（可通过 `LAODOU_HDMI_OUTPUT` 指定）处于 `1920x1080@60`、开启 `xset s off` / `xset s noblank` / `xset -dpms` 并验证 `DPMS is Disabled`，再导入 `DISPLAY`/`XAUTHORITY` 并执行 `systemctl --user restart --no-block tv-session.target`；绝不执行断信号息屏以免触发老电视蓝底「无信号」提示。
* `~/.xsession`（[kiosk-xsession.sh](./session/kiosk-xsession.sh)）与 [openbox-autostart.sh](./session/openbox-autostart.sh) 通过永久正则锁文件 `$XDG_RUNTIME_DIR/laodou-tv/session.lock` 上的不可抢占内核 `flock`（超时默认 `10s`，可通过 `LAODOU_SESSION_LOCK_TIMEOUT_SEC` 调整；守卫间隔可通过 `LAODOU_WATCHDOG_INTERVAL_SEC` 调整）串行保护 `session.token` 校验与 `tv-session.target` 启停。

---

## 5. 验证状态与待真机验收清单

* **已通过本地自动化验证（Mac 仓内脚本与仿真桩，[slice-4-prepare-media-and-deploy.test.ts](../../tests/contracts/slice-4-prepare-media-and-deploy.test.ts)）**：
  * `bash -n` 语法检查、脚本可执行权限、systemd 单元隔离字段核对；
  * 多输出 `xrandr` 负例拦截（`HDMI-2` 为 1080p60 而目标 `HDMI-1` 为 720p 时拒绝拉起）、`DPMS is Disabled` 负例拦截、慢 X11 探针不回滚新会话、状态化 `systemctl restart` 热切换及 `> 2s` 持锁不可偷锁回归。
* **仍待 Debian 13 + N100 真机现场验收**：
  * N100 BIOS 来电自启、`kiosk` 自动登录 Xorg/Openbox、`loginctl enable-linger` 独立拉起 `edge-daemon`；
  * `/srv/tv-media` 独立分区真实挂载校验、真实 `1920x1080@60Hz` 点对点与 MStar 电视画面过扫描实测；
  * 真实 Electron 进程崩溃后 `≤ 1.5s` 重启续播实测，以及 `1080p60` 羽球样片 1 小时 VA-API 硬解实测；
  * Phase 2 联调：`Tailscale Serve` 可信代理身份边界校验、电脑经私网投递 3 集专题 MP4 与客厅大屏「今晚专题」直入 5 项真机验收。
