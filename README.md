# SubPilot

订阅管理、节点拼接与分发的自托管面板。一份代码，两种部署：**Cloudflare Worker**（KV）或 **Docker / Node.js**（SQLite）。

前端是 Vue 3 SPA，后端运行时无关——路由层 `apps/server/src/router.js` 同时被 Worker 入口和 Node 入口调用，业务逻辑只有一份。

```
浏览器（Vue 3 SPA）
  概览 · 订阅 · 组合 · 文件 · 转换 · 同步 · MCP · 设置
        │
        │  /api/*  (Bearer 登录令牌)
        ▼
SubPilot 服务端
   ├── 存储      Worker: KV  /  Node: SQLite
   │             订阅 / 组合 / 文件 / 成品 / 分享码 / 设置
   ├── 节点处理  解析 → JSON 算子链（筛选 / 排序 / 重命名 / 去重 / 自定义脚本）
   ├── 文档管理  规则集 / 模板 / 片段，可生成分发链接与分享链接
   ├── MCP       Streamable HTTP JSON-RPC + PAT，供 Claude Code / Codex 等调用
   ├── 同步      Gist / WebDAV 备份恢复，Telegram 推送
   └── 转换      内置通道 或 外部后端（SCE）──► Clash / sing-box / Shadowrocket …
                    ▲
       /feed/* ─────┘  外部后端回拉处理后的节点
       /download/*  /share/*   客户端只读拉取（分发密钥）
```

## 功能

| 模块 | 能做什么 |
| --- | --- |
| **订阅** | 新增 / 编辑 / 克隆 / 删除；URI 与 Clash YAML 混输；节点级算子链；一个节点一个行号；可拖拽调高编辑区 |
| **组合** | 把多条订阅按顺序拼成一条，统一输出、单独分发 |
| **文件** | 规则集、模板、片段等文本资产，可生成分发链接与带时效的分享码 |
| **转换** | 调外部后端（默认公益 SCE）或内置通道，输出 Clash / sing-box / Shadowrocket 等；参数快照可保存复用 |
| **同步** | GitHub Gist、WebDAV 备份与恢复；Telegram Bot 推送与菜单交互 |
| **MCP** | 内置 MCP 服务端，PAT 分读写两档，12 个工具，模型可直接管理订阅 |
| **设置** | 站点对外地址、分发密钥、主题（亮 / 暗 / 玻璃） |

## 截图

| | |
| --- | --- |
| ![概览](shots/11-概览-玻璃.png) | ![订阅](shots/02-订阅.png) |
| ![订阅编辑](shots/03-订阅编辑.png) | ![转换](shots/06-转换.png) |
| ![文件](shots/05-文件.png) | ![MCP](shots/08-MCP.png) |

更多页面与亮色 / 暗色 / 玻璃三种主题见 [shots/](shots/)。

## 部署

### 方式一：Cloudflare Worker（推荐，零服务器）

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/guanxi660-crypto/SubPilot)

部署表单里只有一个必填项：

| 表单项 | 怎么填 |
| --- | --- |
| 项目名称 | 默认 `subpilot`，可改 |
| `SUBPILOT_TOKEN` | **唯一必填**。随机串（`openssl rand -hex 24`）或 UUID，这就是登录令牌 |
| `SUB_BACKEND` | 已预填公益后端，不用动 |
| 启用预构建 | 保持开启（部署时自动构建前端） |

点「部署」，KV 等资源由 `wrangler.jsonc` 的声明自动创建并绑定。完成后打开分配的
`*.workers.dev` 地址（或绑定的自定义域），输入 `SUBPILOT_TOKEN` 登录。

**换自定义域名**：Dashboard → Worker → Settings → Domains & Routes 解绑 / 绑定。
注意已分发的客户端配置里嵌的是**当时请求的 host**，换域后旧的 `/feed/...`、
`/download/...` 地址会失效，需要重新分发。

### 方式二：Docker / Node.js 自建

仓库自带 SQLite 存储（`node:sqlite`，需 Node 22+）、`Dockerfile`、`docker-compose.yml`
与 Node 适配层（`apps/server/node/`）。

```bash
cp .env.example .env           # 填 SUBPILOT_TOKEN
docker compose up -d --build
```

不用 Docker 也可以直接跑：

```bash
npm run install:all
npm run build
SUBPILOT_TOKEN=<你的令牌> npm start      # 默认 8795 端口
```

数据落在 `DB_FILE` 指定的 SQLite 文件（默认 `apps/server/data/subpilot.db`），备份该文件即可。

### 方式三：本地开发

```bash
npm run install:all
npm run dev:server     # Worker 本地运行时，http://127.0.0.1:8795
npm run dev:web        # Vite dev server，http://127.0.0.1:5175
```

后端令牌固定为 `dev-local-token`（见 `apps/server/wrangler.dev.jsonc`）。

> **改完前端要重启服务端。** Worker 的 assets 清单在启动时快照，重新 build 后新
> hash 的 JS 会 404（`index.html` 已指向新文件，表现为白屏 + 两个 404）。

## 鉴权与分发

| 凭据 | 用途 |
| --- | --- |
| `SUBPILOT_TOKEN` | 登录面板、调用 `/api/*`。为空时受保护接口全部 401（fail-closed） |
| 分发密钥 | `/feed/*`、`/download/*` 的只读访问，由服务端用 HMAC 派生，无需暴露主令牌 |
| 分享码 | `/share/*`，可设时效，适合临时给第三方 |
| PAT（`spp_…`） | 仅用于 `/mcp`，分 `read` / `write`，明文只显示一次，库里存 SHA-256 |

`/mcp` 只认 PAT，不接受主令牌。安全响应头与按路由分档的限流默认开启。

## MCP 接入

面板内置 MCP 服务端（Streamable HTTP，JSON-RPC 2.0），可把 SubPilot 接到
Claude Code / Codex / OpenClaw 等客户端，让模型直接读写订阅。

- 入口：`POST <站点地址>/mcp`，鉴权 `Authorization: Bearer <PAT>`
- 令牌在网页「MCP」页创建，分 `read`（只读）/ `write`（可增删改）两档
- 方法：`initialize` / `ping` / `tools/list` / `tools/call`；`GET`、`DELETE` 返回 405
- 请求体上限 8 MiB（按实际字节数判定）

```json
{
  "mcpServers": {
    "subpilot": {
      "type": "http",
      "url": "https://your-domain/mcp",
      "headers": { "Authorization": "Bearer spp_xxx" }
    }
  }
}
```

工具清单：

| 工具 | scope | 说明 |
| --- | --- | --- |
| `meta.whoami` | read | 当前 Token 的身份与站点信息 |
| `subs.list` / `subs.get` | read | 列出 / 读取订阅 |
| `subs.preview` | read | 预览解析结果，不落库 |
| `subs.create` / `subs.update` / `subs.delete` | write | 增删改订阅 |
| `collections.list` | read | 列出组合 |
| `files.list` | read | 列出文件资产 |
| `convert.link` | read | 生成订阅的转换 / 分发链接 |
| `settings.get` | read | 读取站点设置（敏感字段已脱敏） |
| `stats.get` | read | 读取访问统计 |

## 协议与混输兼容

### 可直接转换的 URI 协议

URI 分享链接会自动转成 mihomo 节点（纯 YAML / 混源输出时），字段映射经真实 mihomo 内核逐节点验证：

| 协议 | 覆盖范围 |
| --- | --- |
| `vless://` | TLS / Reality（pbk、sid）/ ws / grpc / xhttp / ECH |
| `vmess://` | 标准 base64 JSON |
| `trojan://` | TLS / Reality / ws / grpc |
| `ss://` | 含 SS2022、`plugin=obfs-local` / `v2ray-plugin` |
| `hysteria://` / `hysteria2://` / `hy2://` | 含带宽、混淆、`pinSHA256` |
| `tuic://` | v5 |
| `anytls://` | 含 uTLS 指纹 |
| `snell://` | Potatso 社区格式：`snell://PSK@host:port?version=1-6`；`mode` / `userkey` 仅 v6，`obfs` 仅 v3–5 |
| `socks://` / `socks5://` / `http://` / `https://` | 明写 `:80` / `:443` 也能识别 |
| `mierus://` | 一个链接含 TCP+UDP 双绑定时自动拆成两个节点 |

### 需要 YAML 输入的协议

以下协议没有可转换的 URI 格式，必须写成 Clash YAML 才能进入混源输出。**不需要手写
`proxies:` 头**，直接贴 `- name: ...` 节点块即可，SubPilot 会自动识别并补头：

| 协议 | 输入方式 |
| --- | --- |
| `mieru` | Clash YAML，或 `mierus://` 链接（mieru-lite 的输出格式） |
| `wireguard` | Clash YAML |
| `ssh` | Clash YAML |
| `ssr` / `ssd` | Clash YAML |
| `trojan-go` | Clash YAML（或改用标准 `trojan://`） |
| 其他 mihomo 支持的协议 | Clash YAML 原样透传 |

`wireguard://`、`ssr://`、`ssh://` 这类 URI 在混源转 Clash 时**无法安全转换，会被丢弃**
并计入 `X-SubPilot-Dropped`；纯 URI 订阅（不混源）里它们仍按 base64 原样透传。

### 输出格式规则

| 来源构成 | 输出格式 | 说明 |
| --- | --- | --- |
| 纯 URI 节点 | base64 URI 列表 | 原样透传，参数零损耗，兼容所有客户端 |
| 纯 Clash YAML 节点 | Clash YAML | 节点对象原样保留 |
| **URI + YAML 混源** | **Clash YAML** | URI 节点转成 mihomo 对象，不再丢弃 YAML 源节点 |

排查用的响应头：`X-SubPilot-Format`（uri/clash）、`X-SubPilot-Converted`（本次
URI→Clash 转换数）、`X-SubPilot-Dropped`（无法安全转换被丢弃的节点数）。

### 客户端兼容性

| 客户端 | 混源输出（Clash YAML） |
| --- | --- |
| OpenClash / mihomo / Clash Verge Rev | ✅ 全部节点可用 |
| v2rayN / v2rayNG（新版，支持 YAML） | ⚠️ 仅 vless / vmess / trojan / ss 可用；hysteria2 / tuic / anytls 需切 sing-box 内核 |
| 仅支持 base64 订阅的旧客户端 | ❌ 无法识别 |
| **mieru** / **snell** | ❌ mihomo / Surge 系专属，v2ray / sing-box 内核都不支持 |

**建议**：混源订阅用 mihomo 系客户端。主用 v2rayN 的话，单独建一条纯 URI 订阅给它。

### 跳过证书验证（scv）

**作用**：让客户端不校验 TLS 证书链与域名匹配（mihomo 里是 `skip-cert-verify: true`）。

**该开的场景**（满足其一）：

1. 自建节点用自签证书（`openssl` 自签或脚本一键生成）。
2. IP 直连但证书签给域名：`x509: cannot validate certificate for 1.2.3.4 because it doesn't contain any IP SANs`。
3. CDN / 端口转发导致证书域名与连接地址不一致。
4. 证书过期或链不完整，但你确认服务端可信（临时救急，事后修证书）。

报错对照：`certificate signed by unknown authority`、`certificate has expired`、
`certificate is valid for a.com, not b.com`——先开 scv 验证是否纯证书问题；开了能连
就是证书问题，开了还连不上就与证书无关（查端口 / 密码 / 协议版本）。

**不该开的场景**：证书由公信 CA 签发且域名匹配时不要开；不要全局关校验，按节点或按订阅开。

**怎么开**：

| 方式 | 用法 |
| --- | --- |
| 转换页参数 | 勾「跳过证书验证」（`scv=true`），走外部后端时对全部 TLS 节点生效；内置通道不认这个全局开关 |
| 节点 URI 自带 | `insecure=1` / `allow_insecure=1`（hy2 / tuic 常见）→ 该节点自动带 `skip-cert-verify: true` |
| 节点算子 | Quick Settings 填 `{"skip-cert-verify": true}`（仅 Clash YAML 形态的节点可用） |

## 配置

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SUBPILOT_TOKEN` | 空 | **访问令牌，为空时受保护接口全部 401**。必填 |
| `SUB_BACKEND` | `https://subpilot.57995799.xyz` | 转换后端（SCE）地址；留空用公益默认值，也可登录后在「转换」页改 |
| `PORT` | `8795` | Node 运行时监听端口 |
| `DB_FILE` | `apps/server/data/subpilot.db` | Node 运行时的 SQLite 文件路径 |

### 转换后端

默认后端由作者自建、**公益免费提供**，开箱即用；不承诺可用性与稳定性，请勿滥用。
有稳定性要求请自建 [SubConverter-Extended](https://github.com/Aethersailor/SubConverter-Extended)，
并在「转换」页或 `SUB_BACKEND` 指向自己的实例。

当前默认后端版本：<https://subpilot.57995799.xyz/version>

## 目录结构

```
apps/
  server/            后端（运行时无关）
    src/router.js    路由层：Worker 与 Node 共用
    src/index.js     Worker 入口（薄适配层）
    src/api.js       业务接口
    src/mcp.js       MCP 服务端（JSON-RPC + PAT）
    src/nodes.js     节点解析 / 混输 / 行号
    src/operators.js 算子链
    src/convert.js   转换后端对接
    src/sync.js      Gist / WebDAV
    node/            Node 入口 + SQLite 驱动 + 静态资源
  web/               Vue 3 + Vite + Tailwind 前端
scripts/             回归与截图脚本
shots/               README 截图
```

## 截图复现

README 里的截图由 `scripts/shots.mjs` 自动生成（播种演示数据 → Playwright 逐页截图）。
想在自己的部署上复现或更新截图：

```bash
npm run shots          # 需要先 build（读取 apps/web/dist）并启动本地服务 :8795
                       # 令牌默认 dev-local-token，可用 SHOTS_TOKEN 环境变量覆盖
```

脚本带安全守门：库里有非演示数据时会拒绝清空并列出清单（`SHOTS_FORCE=1` 强制放行）。

## 常见问题

**Fork 后用 Workers Builds 部署，报 `vite: not found`**
Cloudflare 构建环境默认 `NODE_ENV=production` 会跳过 devDependencies。本仓库已把构建
依赖放进 `dependencies` 规避；仍报错就在构建配置里设 `NODE_ENV=development`，或用
`npm install --include=dev`。

**构建日志出现 `bun install ... No packages!`**
Cloudflare 自动选了 bun 且在仓库根目录安装，而根 `package.json` 没有依赖（依赖在
`apps/web`、`apps/server`）。任选其一：把 **Install command** 改成
`cd apps/web && npm install`；或把 **Build command** 改成
`cd apps/web && npm install && npm run build`。

**换了域名，客户端全挂**
分发的配置里嵌的是生成时的 host，换域后需重新生成 / 分发。

**Node 自建启动报 `node:sqlite` 不存在**
Node 版本低于 22。升级到 Node 22+ 即可，无需额外依赖。

## 许可与致谢

AGPL-3.0-only，见 [LICENSE](LICENSE)。第三方组件与出处见 [NOTICE](NOTICE)。

算子链 DSL 与 [Sub-Store](https://github.com/sub-store-org/Sub-Store) 部分兼容；
转换能力基于 [SubConverter-Extended](https://github.com/Aethersailor/SubConverter-Extended)。
