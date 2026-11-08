# 面板使用独立 loopback 源与一次性 ticket，而非 DSH 同源路由

DSH 的侧栏浏览器拒绝打开与宿主同源的 URL，而把面板挂在 DSH 的 `webServer` 下又会与同源限制冲突；直接放开跨源则会让 token、SSE 与静态资源暴露在浏览器同源策略之外。决定：面板由插件自建一个仅监听 `127.0.0.1` 的独立 HTTP 服务（随机端口），DSH 的 `/sandbox/config` 只负责签发一次性 ticket；浏览器打开 `http://127.0.0.1:<port>/?ticket=...`，面板用 ticket 兑换 `sessionStorage` token，后续 API 校验 token + Origin + 自定义 header。代价是多一个监听器与生命周期清理点，但换来同源策略内的最小权限、与 DSH 端口解耦，以及卸载时明确的端口回收路径。
