# E牌 · 奴隶与皇帝

《赌博默示录》E牌网页版，独立站点源码，带账号、月度排名、好友和在线对战。

- 线上地址：<https://emperorandslave.netlify.app>
- 静态入口：`public/index.html`
- 备用入口：`public/奴隶与皇帝.html`
- Netlify 配置：`netlify.toml`（publish 目录为 `public`，函数目录为 `netlify/functions`）

## 玩法

- **剧情入局**：开始界面的「剧情入局」按钮会先打开对手强度选择（普通 / 老练 / 恶魔），再进入十二局对局。
- **在线对战**：登录后可从开始界面的「在线对战」进入在线牌桌。
  - **附近**：获得浏览器定位后，以约 1 公里精度的距离匹配在线牌手。
  - **好友**：通过昵称或牌手编号搜索并添加好友，可直接向在线好友发起挑战。
  - 挑战会以弹窗或在线牌桌内横幅提示，60 秒内有效；双方接受挑战并落座后开始对局。
- **排名**：本月累计赢得的筹码排行。剧情与在线对局都计入，支持前十名奖台与完整榜单。
- **账号**：昵称 + 密码注册登录，scrypt 密码哈希，30 天会话；支持头像印记与牌手编号。

## 技术结构

- `public/`：静态游戏页面（单文件 HTML，CSS/JS 内联）。
- `netlify/functions/`：Netlify Functions v2 接口。
  - `auth.mjs`：注册、登录、会话恢复、退出、头像更新。
  - `social.mjs`：月度排行榜、好友申请/处理/移除、搜索、剧情战绩上报。
  - `online.mjs`：在线状态、附近匹配、挑战协议、权威房间状态机、在线战绩结算。
- `netlify/lib/ecard-core.mjs`：账号、会话、玩家数据、排名与通用数据工具。
- `netlify/lib/ecard-game.mjs`：十二局对局、发牌、落牌、和局延迟结算、加赛与胜负逻辑。
- `netlify/lib/store.mjs`：存储后端选择。配置 Supabase 时使用 Supabase Postgres，否则回退到 Netlify Blobs。
- `netlify/lib/supabase-store.mjs`：用 Supabase REST + 原子 RPC 模拟原来的 KV 存储接口。
- `supabase/ecard_schema.sql`：Supabase Postgres 的 `ecard_kv` 表、版本触发器与原子写入函数。

## 接入 Supabase

1. 在 Supabase 项目的 SQL Editor 中执行 `supabase/ecard_schema.sql`（可重复执行）。
2. 在 Netlify 站点环境变量中设置：
   - `SUPABASE_URL`：`https://<project-ref>.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY`：Supabase 项目设置里的 `service_role` key（只在服务端使用，不要提交到 Git）
   - `ECARD_STORAGE=supabase`：显式切换到 Supabase。只配置前两个变量不会切换线上，这样可以在建表完成前安全部署代码；设为 `blobs` 可强制切回原存储。
3. 重新部署。

> Netlify 的 Secrets Scanning 会把“机密环境变量”的值在仓库源码中的出现判定为泄露。`ECARD_STORAGE` 的值是 `supabase`，会出现在多个源码文件中，因此**不要**勾选它的“包含机密值”，只需要把 `SUPABASE_SERVICE_ROLE_KEY` 设为机密值。否则构建会因为 `Secrets scanning found secrets in build` 失败。`SUPABASE_URL` 可以设为机密值，但不要把实际值写进仓库。

本地的 `.env.example` 是模板；`.env` 已被 `.gitignore` 忽略。未配置 Supabase 时，线上会继续使用原来的 Netlify Blobs 数据，因此可以安全地逐步切换。

> 已在使用 Netlify Blobs 的站点如需保留旧账号、好友或战绩，请在切换前先做一次数据迁移；否则新环境从空库开始。

## 本地开发

- 页面必须通过 HTTP(S) 访问，`file://` 可运行剧情模式，但无法使用账号与在线接口。
- 安装依赖后，可在 Netlify Dev 或任意静态 + Functions 本地运行时中启动。
- 接口与房间逻辑的集成测试脚本位于工作区 `ecard-build/`，使用内存 Blob 替代真实存储；`ecard-build/supabase-store-test.mjs` 用模拟 REST 服务验证 Supabase 适配器契约。
