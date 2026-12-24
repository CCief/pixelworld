// PixelWorld 后端地址（Cloudflare Pages Functions + D1，全球边缘节点）
//   前端（Cloudflare Pages 或 GitHub Pages）都通过这个地址读写数据；末尾不要加斜杠。
//   Cloudflare Pages 自己同源访问这个地址也可以，跨域已放开（CORS *）。
//
// 想临时换后端（例如本地调试 npm start 的 8787）：打开页面右下角「?」→「后端服务器设置」里填写，
// 只保存在当前浏览器 localStorage；把这里留空则表示「使用当前站点同源」。
window.PIXELWORLD_API_BASE = "https://pixelworld-canvas.pages.dev";
