# proxy-pixiv (Pixiv-Companion 服务端代理插件)

专为 [SillyTavern-Pixiv-Companion](https://github.com/JiXun-dfwe/SillyTavern-Pixiv-Companion) 配套的 **SillyTavern 服务端代理插件**，提供 Pixiv API 代理、图片流转发、Cookie 持久化与 Ugoira 动图解包支持。

## 懒人一键安装（支持自动更新）

1. 确保 SillyTavern 根目录 `config.yaml` 中开启了服务端插件：
   ```yaml
   enableServerPlugins: true
   enableServerPluginsAutoUpdate: true
   ```
2. 在 SillyTavern 根目录执行：
   ```bash
   git clone https://github.com/JiXun-dfwe/proxy-pixiv.git plugins/pixiv-proxy
   ```
3. 重启 SillyTavern 服务端即可生效。此后每次重启 SillyTavern，都会自动拉取本仓库最新更新。
