# proxy-pixiv

[SillyTavern-Pixiv-Companion](https://github.com/JiXun-dfwe/SillyTavern-Pixiv-Companion) 的服务端代理，支持作为 **SillyTavern 服务端插件** 或 **零依赖独立 HTTP 服务** 运行，提供 Pixiv API 代理、图片防盗链转发、Cookie 持久化与 Ugoira 动图解包。

## 方式一：作为 SillyTavern 服务端插件

1. 在 SillyTavern 根目录 `config.yaml` 中开启：
   ```yaml
   enableServerPlugins: true
   enableServerPluginsAutoUpdate: true
   ```
2. 在 SillyTavern 根目录克隆：
   ```bash
   git clone https://github.com/JiXun-dfwe/proxy-pixiv.git plugins/pixiv-proxy
   ```
3. 重启 SillyTavern 即可生效，此后每次启动会自动拉取更新。

## 方式二：作为独立 HTTP 服务运行（适用于 TauriTavern 等）

无需安装任何第三方 npm 依赖，确保本机已安装 Node.js 18+ 后执行：

```bash
git clone https://github.com/JiXun-dfwe/proxy-pixiv.git
cd proxy-pixiv
node index.mjs
```

- 默认监听 `http://127.0.0.1:8787`，可通过 `--port 8787`、`--host 0.0.0.0` 或环境变量 `PORT`、`HOST` 自定义。
- 启动后在酒馆扩展面板「Pixiv 插图」→「账号 Cookie 与调试」→「独立代理地址」填入 `http://127.0.0.1:8787` 即可。

