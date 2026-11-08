# 沙盘 UI 走本地 Web 面板，而非原生 DSH UI 插件

沙盘是图表、动画和实时状态密集的可视化产品，原生 DSH slot 体系约束多、迭代慢。决定：Host 插件在 loopback 提供 Web 面板，Client 插件通过 `ctx.sidebarRight.openTab('browser', { params: { url } })` 把它嵌入右侧栏，不写原生 React slot 面板。代价是外观不完全原生、受 iframe sandbox 限制，并需要自行管理静态资源与端口。
