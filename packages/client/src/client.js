window.__ModuleLoader__.load({
  id: "@aby/dsh-ashare-sandbox",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    // seed word：宿主 ModuleLoader 的 require 只解析这几个模块名。
    // 沙盘工作台入口（Hub/Icon）用 React createElement（无 JSX，与 film-studio 同款）。
    let react = require("react");
    let jsxRuntime = require("react/jsx-runtime");
    let h = react.createElement;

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
      // 远程（HTTPS）部署：面板服务绑定宿主 loopback，浏览器不可达。改写为
      // 反代公网路径（/aby-panel/ —— 见 nginx 同名 location）。
      // main 槽的 Hub 是宽屏区域，显式切 view=full（三列布局）；窄侧栏浏览器
      // tab 不带该参数，保持单列 sidebar 布局。
      if (location.protocol === "https:"
        && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1")) {
        const proxied = new URL("/aby-panel/", location.origin);
        url.searchParams.forEach((value, key) => proxied.searchParams.set(key, value));
        if (!proxied.searchParams.has("view")) proxied.searchParams.set("view", "full");
        return proxied.toString();
      }
      if (!url.searchParams.has("view")) {
        // 宽视口（>=900px）时默认全屏三列布局；窄侧栏保持单列。
        if (window.innerWidth >= 900) url.searchParams.set("view", "full");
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

      registerStandaloneEntry(ctx);
    }

    // ── 独立入口（仿 dsh-film-studio 的「影片工作台」模式）───────────────
    // 左侧图标栏入口（sidebar.panellist）+ main 槽 Hub 页。Hub 不重写面板 UI，
    // 而是经 /sandbox/config 取 ticket 后以 iframe 嵌入面板
    // （远程部署走 /aby-panel/ 反代，见 panelUrl 的重写逻辑）。
    // 注册全程声明感知（ctx.slots.inject）+ 分段 try/catch：入口失败只丢入口，
    // 绝不拖垮 /sandbox 命令与浏览器 tab 两条既有通路。
    function AbySandboxIcon(ownerProps) {
      const size = Number.isFinite(ownerProps && ownerProps.size) ? ownerProps.size : 16;
      return h("svg", {
        width: size,
        height: size,
        viewBox: "0 0 16 16",
        fill: "currentColor",
        "aria-hidden": "true",
        focusable: "false",
      },
        // K 线三根 + 量柱：A 股沙盘的视觉隐喻
        h("path", { d: "M3 9h1.6v5H3zM3.8 2v7H2.2V2h1.6zM8.2 6h1.6v8H8.2zM9 1v5H7.4V1H9zM13.4 4h1.6v10h-1.6zM14.2 2v2h-1.6V2h1.6z" }));
    }

    function AbySandboxHub() {
      const [state, setState] = react.useState({ kind: "loading" });
      const [epoch, setEpoch] = react.useState(0);
      react.useEffect(() => {
        let cancelled = false;
        setState({ kind: "loading" });
        fetchPanelUrl()
          .then((url) => { if (!cancelled) setState({ kind: "ready", url: panelUrl(url) }); })
          .catch((error) => {
            if (cancelled) return;
            setState({ kind: "error", message: String((error && error.message) || error) });
          });
        return () => { cancelled = true; };
      }, [epoch]);

      if (state.kind === "loading") {
        return h("div", { style: HUB_FRAME_STYLE, "data-aby-hub": "loading" }, "正在获取沙盘面板地址…");
      }
      if (state.kind === "error") {
        return h("div", { style: { ...HUB_FRAME_STYLE, flexDirection: "column", gap: 12 }, "data-aby-hub": "error" },
          h("div", { role: "alert" }, "面板地址获取失败：" + state.message),
          h("button", { type: "button", onClick: () => setEpoch((n) => n + 1) }, "重试"));
      }
      return h("div", { style: HUB_FRAME_STYLE, "data-aby-hub": "ready" },
        h("div", { style: { display: "flex", justifyContent: "flex-end", padding: "4px 8px", gap: 12, alignItems: "center" } },
          h("span", { style: { opacity: 0.65, fontSize: 12, marginRight: "auto" } }, "沙盘工作台（模拟数据，不构成投资建议）"),
          h("a", { href: state.url, target: "_blank", rel: "noopener noreferrer" }, "在新窗口打开")),
        h("iframe", {
          src: state.url,
          title: "A 股博弈沙盘",
          style: { flex: 1, width: "100%", border: "0", minHeight: 0 },
        }));
    }

    const HUB_FRAME_STYLE = { height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" };

    function registerStandaloneEntry(ctx) {
      if (!ctx.slots || typeof ctx.slots.inject !== "function") {
        console.warn("[aby-sandbox] ctx.slots 不可用，跳过沙盘工作台独立入口");
        return;
      }
      ctx.effect(() => {
        const disposers = [];
        const collect = (off) => { if (typeof off === "function") disposers.push(off); };
        const declareAware = (slotName, what, build) => {
          const deploy = () => {
            try {
              return build();
            } catch (error) {
              console.error(`[aby-sandbox] ${slotName} 注册失败（入口跳过）`, error);
              return undefined;
            }
          };
          return ctx.slots.inject(slotName, deploy);
        };
        try {
          // 左侧图标栏入口。id 必须与 main 槽的 key 一致，点击图标即选中本面板。
          collect(declareAware("sidebar.panellist", "sidebar entry", () => ctx.slots.register({
            name: "sidebar.panellist",
            id: HUB_ID,
            order: 6,
            label: () => "沙盘工作台",
          }, AbySandboxIcon)));
          // root scope 的 Hub 页面（iframe 嵌入面板，ticket 由 /sandbox/config 签发）。
          collect(declareAware("main", "hub page", () => ctx.slots.register({
            name: "main",
            key: HUB_ID,
            inject: () => ({}),
          }, AbySandboxHub)));
        } catch (error) {
          console.error("[aby-sandbox] 独立入口注册失败（/sandbox 命令不受影响）", error);
        }
        return () => {
          for (const off of disposers.reverse()) {
            try { off(); } catch (error) { console.warn("[aby-sandbox] 入口 dispose 失败", error); }
          }
        };
      }, "aby-sandbox.standalone-entry");
    }

    const HUB_ID = "aby-sandbox-hub";

    const inject = ["commandUi", "sidebarRight", "slots"];
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
