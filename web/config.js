// PixelWorld 后端地址
//   - 前端页面现在由本机 Node 后端（server/）直接托管，再通过 SakuraFrp 内网穿透暴露到公网：
//     http://frp-end.com:20075/  —— 页面与接口同源，所以这里留空。
//   - 只有把 web/ 单独部署到别的静态站点时才需要在这里填后端地址；GitHub Pages 是 HTTPS，
//     浏览器会拦截对 HTTP 后端的请求，因此 web/index.html 在 GitHub Pages 上会自动跳到穿透地址。
//   - 想临时换后端：打开页面右下角「?」→「后端服务器设置」里填写（只存在当前浏览器）。
window.PIXELWORLD_API_BASE = "";
