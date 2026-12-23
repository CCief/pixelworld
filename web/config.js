// 方案 A（GitHub Pages 静态前端 + 本机后端）：
//   把下面的地址改成你本机后端经内网穿透暴露出来的 HTTPS 地址，例如：
//   window.PIXELWORLD_API_BASE = "https://4dzjvo-ip-223-166-250-135.tunnelmole.net";
//   末尾不要加斜杠。所有账号/积分/像素数据都存在后端本机的 data/pixelworld.db，不经过任何云数据库。
//
// 当前值 = 本机 8787 端口经 tunnelmole 临时暴露的公网地址（2026-12-23 上线时生成）。
// 如果隧道重启后地址变了，把新地址填到这里并重新 push 即可；也可以在页面右下角「?」→「后端服务器设置」里临时填写
// （保存在浏览器 localStorage，仅当前浏览器生效）。
//
// 留空表示使用当前站点同源：本机直接打开 http://localhost:8787 时会自动走同源，不受这里影响；
// 若把整个网站（前后端）通过内网穿透对外提供，也保持留空即可。
window.PIXELWORLD_API_BASE = "https://nky8z5-ip-223-166-250-135.tunnelmole.net";
