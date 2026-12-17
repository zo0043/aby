import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  // P3 部署约定：面板经 nginx /aby-panel/ 反代（remote 部署），本地 loopback 面板
  // 通过 PanelServer 支持同前缀。base 必须固定，否则 npm run build 会丢失前缀。
  base: '/aby-panel/',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:3080',
      '/sandbox': 'http://127.0.0.1:3080',
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
