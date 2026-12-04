# Debian 13 (N100) 部署说明（Phase 1）

目标主机运行单登录图形用户 `kiosk` + 双独立 `systemd --user` 单元，实现与 X11 解耦的持久化后台服务以及崩溃 `<= 1.5s` 热恢复的前端播放壳。

## 1. 一次准备目录与媒体卷标识（root）

必须先确认独立媒体分区已挂载在 `/srv/tv-media`（挂失败即中止，严禁写入根分区），并按 `edge-daemon` 权限要求建齐 `incoming`、`objects` 与 `.staging`：

```bash
bash -euo pipefail -c '
  mountpoint -q /srv/tv-media
  id -u kiosk >/dev/null 2>&1 || useradd -m -s /bin/bash kiosk
  install -d -o kiosk -g kiosk -m 0750 /var/lib/laodou-tv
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

> 严禁直接从 Mac 拷贝 `node_modules/` 到 Debian x64 主机；必须在目标架构安装依赖并执行 `pnpm build`（编译 `better-sqlite3` 原生绑定）。

### 运行时系统前置依赖（`apt`）

- Node.js 22+、`pnpm`、`python3`（`edge-daemon`、`openbox-autostart.sh`/`kiosk-xsession.sh` 及离线素材准备工具 `prepare-media` 均依赖标准 `python3` 与 `fcntl`/`ctypes` 实现防符号链接文件锁与原子拒绝覆盖提交）
- `ffmpeg` / `ffprobe`、`openbox`、`xorg`、`x11-xserver-utils`（`xrandr`/`xset`/`xdpyinfo`）、`unclutter`、`util-linux`（`flock`）

## 2. 安装 `systemd --user` 与 Debian X11 / Openbox 会话入口（kiosk）

Debian `openbox-session` 使用 `~/.xsession` 作为图形会话生命周期入口（`~/.config/openbox/autostart` 在会画面启动后异步触发）：

```bash
mkdir -p ~/.config/systemd/user ~/.config/openbox ~/.config/laodou-tv
cp deploy/debian/systemd/user/edge-daemon.service ~/.config/systemd/user/
cp deploy/debian/systemd/user/tv-session.target ~/.config/systemd/user/
cp deploy/debian/systemd/user/tv-kiosk.service ~/.config/systemd/user/
cp deploy/debian/session/kiosk-xsession.sh ~/.xsession
cp deploy/debian/session/openbox-autostart.sh ~/.config/openbox/autostart
chmod +x ~/.xsession ~/.config/openbox/autostart

cat > ~/.config/laodou-tv/env << 'EOF'
LAODOU_MEDIA_VOLUME_ID=laodou-n100-media-01
EOF

systemctl --user daemon-reload
systemctl --user enable --now edge-daemon.service
systemctl --user enable tv-kiosk.service
```

## 3. 隔离边界核对清单

- `edge-daemon.service` 挂在 `default.target`（配合 `linger` 随开机自启，不依赖 `DISPLAY` 或 Xorg），且不设任何 `PartOf=tv-session.target` 或 `BindsTo=tv-kiosk.service`。
- `tv-kiosk.service` 仅 `Wants=edge-daemon.service`（不使用 `Requires=`），保证重启 `edge-daemon` 时大屏视频不断播；仅在 `openbox-autostart.sh` 实测 X11 就绪、确认**所选目标 HDMI 输出**处于 `1920x1080@60` 且确认 DPMS 关闭后导入 `DISPLAY` / `XAUTHORITY` 并拉起 `tv-session.target`。
- 会话代次令牌（`LAODOU_SESSION_TOKEN`）绑定在 `~/.xsession`（`kiosk-xsession.sh`）退出清理钩子与 X11 守卫之间：仅当令牌仍归属当前活跃会话时才停止 `tv-session.target`（绝不影响新会话与后台 `edge-daemon.service`）。
- Openbox 会话仅关闭屏保与 DPMS（`xset -dpms`），绝不执行断信号息屏以免触发老电视蓝底「无信号」提示。
