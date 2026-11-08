window.__ModuleLoader__.load({
  id: "@aby/dsh-ashare-sandbox",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    async function fetchPanelUrl() {
      const response = await fetch("/sandbox/config", {
        headers: { accept: "application/json", "x-sandbox-request": "1" },
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error(`sandbox config failed: ${response.status}`);
      const payload = await response.json();
      const url = payload && payload.data && payload.data.panelUrl;
      if (!url) throw new Error("sandbox config returned no panelUrl");
      return url;
    }

    function panelUrl(base) {
      const url = new URL(base);
      if (!url.searchParams.has("theme")) {
        const theme = document.documentElement.dataset.theme
          || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
        url.searchParams.set("theme", theme);
      }
      if (!url.searchParams.has("locale")) {
        url.searchParams.set("locale", document.documentElement.lang || "zh-CN");
      }
      return url.toString();
    }

    function apply(ctx) {
      const dispose = ctx.commandUi.decorate({
        name: "sandbox",
        available: () => true,
        ui: {
          kind: "action",
          run: async () => {
            try {
              const url = await fetchPanelUrl();
              await ctx.sidebarRight.openTab("browser", { params: { url: panelUrl(url) } });
            } catch (error) {
              console.warn(
                "[aby-sandbox] 无法获取面板地址（Desktop/无 webServer 时属预期）。"
                + "请运行 /sandbox url 手动打开。",
                error,
              );
            }
          },
        },
      });
      ctx.effect(() => dispose, "aby-sandbox.client-decoration");
    }

    const inject = ["commandUi", "sidebarRight"];
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
