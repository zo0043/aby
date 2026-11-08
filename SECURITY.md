# Security Policy

## 定位

Aby 是本地自用研究工具：面板只绑定 `127.0.0.1` + ephemeral port，访问需一次性 ticket，写操作有 same-origin 校验；不连接券商、不存放凭据、不上传任何数据。

## 报告漏洞

请通过 GitHub 的 **Security → Report a vulnerability**（private advisory）提交，或开一个不含 exploit 细节的 Issue 示意。不要在公开 Issue 里贴凭据、token 或他人隐私数据。

## 支持范围

仅 `main` 分支的最新提交。历史 tag 不单独维护安全补丁。

## 已知边界（非漏洞）

- ticket 在 TTL 内可重复用于导航（设计如此，便于侧栏 iframe 刷新）；过期返回 401。
- 未登录 DSH 时 `/plugins/<id>/client.js` 返回 404（路由受会话 cookie 保护）。
- LLM 凭据由宿主 DSH 管理，本仓库不读取、不存储。