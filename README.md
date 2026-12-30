# FrpcBuddy

面向 Windows 的 **frpc 桌面端口穿透管理工具**（基于 Electron），内置 `frpc v0.61.1`，开箱即用，告别手写 `frpc.toml` 和黑框命令行。

## 核心特性

- **单条独立开关 + 无感热重载**：通过 frpc 本地管理接口（`/api/reload`）动态生效，开启或关闭某条映射时**其他在线隧道不断线**；开启任意一条自动拉起 frpc，关闭最后一条自动停止进程。
- **全部暂停 / 一键恢复**：暂停时保留所有已开启映射清单，随时一键恢复；暂停状态下单独打开某条映射时，仅启动刚点的那一条，避免误将全部端口暴露到公网。
- **快捷添加 & 批量导入**：填写本地端口后按默认偏移量（默认 `+10000`，如 `8080 → 18080`）自动推算公网端口；支持 `8080, 3000` 或 `8080->18080` 格式批量导入（导入后默认关闭，按需开启）。
- **双维度通道健康度监测**：窗口可见时每 4 秒结合 frpc `/api/status` 与本地 TCP 端口监听探测（UDP 仅查通道状态），直观展示「通道在线 · 本地已就绪」「通道在线 · 本地未监听」「启动失败」等真实状态；最小化到托盘后自动停止轮询以节省资源。
- **端口冲突与范围拦截**：同一协议同时开启的公网端口重复会提前拦截（关闭态允许复用，TCP/UDP 同端口可共存）；支持设置服务器允许公网端口范围提前校验。
- **托盘常驻 & 开机静默自启**：支持最小化到右下角系统托盘后台运行、启动时自动恢复上次开启的映射，以及 Windows 开机自启并静默最小化到托盘。
- **一键导出 `frpc.toml`**：导出的标准配置自动剔除本地临时管理接口及随机密码，便于备份或在其他设备复用。
- **个人版 / 分享版双版本隔离打包**：支持构建预置个人配置的「个人版」和全空白的「分享版」，两版数据目录完全隔离，互不干扰。

---

## 一、服务器端配置（frps）

FrpcBuddy 客户端需要连接一台具备公网 IP 的服务器，并在该服务器上运行 **frps**。推荐服务端与客户端内置版本保持一致（**`v0.61.1`**）。

### 1. 下载并安装 frps（Linux）

登录你的云服务器（以下以 Linux `amd64` 为例；ARM 服务器请将 `amd64` 改为 `arm64`）：

```bash
# 1) 下载 frp v0.61.1
curl -fLO https://github.com/fatedier/frp/releases/download/v0.61.1/frp_0.61.1_linux_amd64.tar.gz

# 2) 解压并安装 frps 二进制
tar -zxvf frp_0.61.1_linux_amd64.tar.gz
sudo install -m 755 frp_0.61.1_linux_amd64/frps /usr/local/bin/frps

# 3) 创建配置目录并验证版本
sudo mkdir -p /etc/frp
frps -v
```

### 2. 生成访问秘钥（Token）

建议生成一个 32 位随机十六进制字符串作为鉴权秘钥，客户端与服务端需保持一致：

```bash
openssl rand -hex 16
```

### 3. 编写服务端配置文件 `/etc/frp/frps.toml`

执行 `sudo nano /etc/frp/frps.toml`（或使用 `vim`），填入以下内容并替换 `auth.token`：

```toml
# 客户端连接端口（需与 FrpcBuddy「应用设置 → 连接端口」一致，客户端默认 7001）
bindPort = 7001

# 鉴权配置（务必替换为强随机秘钥）
auth.method = "token"
auth.token = "替换为你的强随机秘钥"

# HTTP / HTTPS 域名穿透监听端口（仅使用 TCP/UDP 时可注释掉）
vhostHTTPPort = 80
vhostHTTPSPort = 443

# 限制允许映射的公网端口段（推荐配置，降低暴露面；与客户端「服务器允许公网端口范围」保持一致）
allowPorts = [
  { start = 6000, end = 6100 },
  { start = 10000, end = 30000 }
]

# 日志输出（systemd 托管时直接输出到 console，可用 journalctl 查看）
log.to = "console"
log.level = "info"

# 可选：服务端 Web 管理面板（如不需要建议保持注释；若启用请务必使用强密码或仅绑定 127.0.0.1）
# webServer.addr = "127.0.0.1"
# webServer.port = 7500
# webServer.user = "admin"
# webServer.password = "替换为强密码"
```

### 4. 配置 systemd 后台常驻与开机自启

创建服务文件 `/etc/systemd/system/frps.service`：

```bash
sudo tee /etc/systemd/system/frps.service >/dev/null <<'EOF'
[Unit]
Description=frp Server (frps)
After=network-online.target syslog.target
Wants=network-online.target

[Service]
Type=simple
Restart=on-failure
RestartSec=5s
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
LimitNOFILE=1048576

[Install]
WantedBy=multi-user.target
EOF
```

启动并设为开机自启：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now frps

# 查看运行状态与实时日志
sudo systemctl status frps
sudo journalctl -u frps -f
```

看到 `frps started successfully` 即表示服务端启动成功。

### 5. 放行云服务器安全组与系统防火墙

必须在**云厂商控制台（安全组/防火墙）**以及**服务器系统防火墙（如 ufw / firewalld）**同时放行以下端口：

| 端口 | 协议 | 用途 | 是否必需 |
| --- | --- | --- | --- |
| `7001` | TCP | frpc 客户端与 frps 服务端通信（`bindPort`） | 必需 |
| `6000-6100`、`10000-30000` | TCP / UDP | 映射对外暴露的公网端口段（与 `allowPorts` 对应） | 必需（按你的范围调整） |
| `80` / `443` | TCP | HTTP / HTTPS 域名穿透（`vhostHTTPPort` / `vhostHTTPSPort`） | 仅需域名穿透时放行 |

系统防火墙放行示例（按你服务器实际使用的防火墙二选一）：

```bash
# Ubuntu / Debian (ufw)
sudo ufw allow 7001/tcp
sudo ufw allow 6000:6100/tcp
sudo ufw allow 10000:30000/tcp
sudo ufw allow 10000:30000/udp
# 如需 HTTP/HTTPS 域名穿透：
# sudo ufw allow 80/tcp
# sudo ufw allow 443/tcp
```

```bash
# CentOS / Rocky / AlmaLinux (firewalld)
sudo firewall-cmd --permanent --add-port=7001/tcp
sudo firewall-cmd --permanent --add-port=6000-6100/tcp
sudo firewall-cmd --permanent --add-port=10000-30000/tcp
sudo firewall-cmd --permanent --add-port=10000-30000/udp
# 如需 HTTP/HTTPS 域名穿透：
# sudo firewall-cmd --permanent --add-port=80/tcp
# sudo firewall-cmd --permanent --add-port=443/tcp
sudo firewall-cmd --reload
```

### 6. HTTP / HTTPS 域名映射补充说明

如果需要使用 HTTP / HTTPS 映射：
1. 在域名 DNS 解析商处添加 `A` 记录，将域名（或泛域名 `*.example.com`）指向你的服务器公网 IP。
2. 确保服务器 `80` / `443` 端口未被 Nginx、Caddy 或 Apache 占用（如果已被 Nginx 占用，可将 `vhostHTTPPort` 改为例如 `8080`，再由 Nginx 按域名反代至 `127.0.0.1:8080`）。

---

## 二、客户端使用方法（FrpcBuddy）

### 1. 启动客户端

- **打包版用户**：直接双击运行便携版 `FrpcBuddy-*.exe`，或通过安装版 `FrpcBuddy-Setup-*.exe` 安装后从桌面/开始菜单启动。
- **源码运行**：需要 Node.js 18+（Windows 环境）：

```powershell
npm install
npm start
```

### 2. 首次配置（应用设置）

打开左侧菜单 **「应用设置」**：

1. **服务器连接**
   - **服务器地址**：填写你的服务器公网 IP 或域名（例如 `203.0.113.10` 或 `frp.example.com`）。
   - **连接端口**：填写与服务端 `bindPort` 一致的端口（默认 `7001`）。
   - **访问秘钥**：填写与服务端 `auth.token` 一致的秘钥。
2. **端口映射规则**
   - **默认端口偏移量**：默认 `10000`。新增映射时输入本地端口（例如 `8080`），公网端口会自动填入 `18080`；设为 `0` 表示默认同名端口。
   - **服务器允许公网端口范围（可选）**：建议填写与服务端 `allowPorts` 一致的范围（例如 `6000-6100, 10000-30000`），避免填入未放行端口。
3. **启动与系统**
   - 按需开启 **「启动软件时自动恢复上次开启的映射」** 和 **「开机自启并静默最小化到托盘」**。
4. 点击右上角 **「保存设置」**。如果此时已有运行中的映射且修改了服务器地址/端口/秘钥，程序会自动平滑重连新服务器。

### 3. 添加与管理端口映射（映射中心）

- **单条快捷新增**：
  1. 选择协议（`TCP`、`UDP`、`HTTP`、`HTTPS`）。
  2. 输入 **本地端口**（`TCP`/`UDP` 会按偏移量自动推算服务器公网端口，也可手动修改；`HTTP`/`HTTPS` 则填写访问域名，多个域名用逗号分隔）。
  3. 如需穿透局域网内其他机器，点击下方 **「本地目标：127.0.0.1」** 可改为目标内网 IP（如 `192.168.1.20`）。
  4. 点击 **「添加并开启」**，映射会立即生效（若公网端口与已开启规则冲突或尚未填写服务器地址，会自动降级为关闭状态加入列表并给出提示）。
- **批量导入**：
  - 点击顶部 **「批量导入」**，支持逗号、空格或换行分隔，例如：
    - 仅写本地端口（按默认偏移推算）：`8080, 3000, 5173`
    - 显式指定映射关系：`8080->18080, 3000:13000`
  - 弹窗内可实时预览解析结果，导入后默认全部处于**关闭**状态，可在列表中按需逐条拨动开关开启。
- **单条操作**：
  - **开关**：逐条开启/关闭，运行中走热重载，不影响其他在线隧道。
  - **复制图标**：一键复制公网访问地址（如 `服务器地址:18080` 或 `http://example.com`）。
  - **编辑 / 删除**：修改已开启的映射会自动热重载生效。
- **全局控制**：
  - 顶部 **「全部暂停」** 会停止 frpc 但记住所有已勾选条目；点击 **「恢复运行」** 一键还原。
  - 右上角 **刷新图标** 可立即主动触发一次通道与本地端口状态探测。
  - 点击窗口关闭按钮可选择 **「最小化到托盘」**（后台继续运行）或 **「直接退出」**（清理 frpc 进程并退出）。

### 4. 健康度状态说明

| 状态标签 | 含义 |
| --- | --- |
| `通道在线 · 本地已就绪` | 服务端穿透已建立，且本地目标端口正在监听服务，可直接公网访问 |
| `通道在线 · 本地未监听` | 服务端穿透已建立，但本机对应端口尚未启动程序（访问会报连接被拒绝） |
| `通道在线` | UDP 映射已建立（UDP 无连接握手，不探测本地监听） |
| `连接中...` | 正在与 frps 握手或等待本地管理接口状态返回 |
| `启动失败` | 服务端拒绝注册（例如端口已被他人占用或不在 `allowPorts` 范围内），下方会展示具体错误原因 |
| `已暂停` / `已关闭` | 当前处于全局暂停态或单条关闭状态 |

### 5. 日志排查与配置导出

- **运行日志**：切换到左侧 **「运行日志」**，可实时查看 frpc 启动、热重载与服务端返回的全部日志，支持关键词筛选、一键复制和清空。
- **导出配置**：在 **「应用设置」** 点击 **「导出 frpc.toml」**，即可保存干净的标准 TOML 配置文件。

---

## 三、开发、测试与打包构建

### 1. 运行单元测试

项目使用 Node.js 内置测试运行器（`node:test`），所有测试均在隔离环境中运行，不会改动本机真实配置或拉起真实 frpc：

```powershell
npm test
```

### 2. 构建 Windows 便携版与安装版

项目提供了双模式构建脚本 [build.mjs](build.mjs)，每次构建会同时产出 **便携版（portable）** 与 **NSIS 安装版（Setup）** 并汇总到 `dist/` 目录：

- **构建分享版（空白配置，可直接发给朋友使用）**：
  ```powershell
  node build.mjs blank
  ```
  产物：`dist/FrpcBuddy-Share-1.0.0.exe`、`dist/FrpcBuddy-Share-Setup-1.0.0.exe`（数据目录：`%LOCALAPPDATA%\frpcbuddy-share`）。

- **构建个人版（预置你的服务器与默认隧道）**：
  1. 复制 `build-configs/personal.example.json` 为 `build-configs/personal.json`。
  2. 在 `build-configs/personal.json` 中填入你的服务器地址、端口、秘钥及常用隧道（该文件以及构建生成的 `default-config.json`、`build-flavor.json` 均已加入 `.gitignore`，不会被 Git 提交）。
  3. 执行构建：
     ```powershell
     node build.mjs personal
     ```
  产物：`dist/FrpcBuddy-1.0.0.exe`、`dist/FrpcBuddy-Setup-1.0.0.exe`（数据目录：`%LOCALAPPDATA%\frpcbuddy`）。

---

## 四、本地配置与数据目录

应用运行期间保存的 `config.json`、生成的 `frpc.toml` 以及解压后的运行时 `bin/frpc.exe` 默认存放于：

- 个人版 / 开发运行：`%LOCALAPPDATA%\frpcbuddy\`
- 分享版：`%LOCALAPPDATA%\frpcbuddy-share\`

> 若系统策略导致 `%LOCALAPPDATA%` 不可写，程序会自动降级至应用同级 `.runtime-data\` 或系统临时目录，并尽量承接原有旧配置。

---

## 五、常见问题排查

1. **一直提示连接超时 / 登录失败**
   - 检查服务器 `frps` 是否正在运行（`sudo systemctl status frps`）。
   - 核对云服务器**安全组**与系统防火墙是否放行了 TCP `7001`（或你自定义的 `bindPort`）。
   - 核对客户端「应用设置」中的连接端口与服务端 `bindPort` 是否一致。
2. **日志提示 `authorization failed` / `token doesn't match`**
   - 客户端「访问秘钥」与服务端 `/etc/frp/frps.toml` 中的 `auth.token` 不一致，请检查是否多粘贴了空格。
3. **单条映射显示「启动失败」**
   - 常见原因 1：公网端口不在服务端 `allowPorts` 允许范围内。
   - 常见原因 2：该公网端口已被服务端其他客户端或服务器上运行的进程占用，请更换公网端口。
   - 常见原因 3：HTTP/HTTPS 映射填写的域名已被其他隧道占用，或服务端未开启 `vhostHTTPPort` / `vhostHTTPSPort`。
4. **显示「通道在线 · 本地未监听」**
   - 穿透本身已通，只是你电脑上的本地服务还没启动，或服务只绑定了其他端口/网卡地址。
5. **Windows 杀毒软件误报 `frpc.exe`**
   - `frpc` 作为通用内网穿透工具偶发被部分杀软静态查杀；如遇拦截，请将应用目录及数据目录下的 `bin/frpc.exe` 加入白名单。
