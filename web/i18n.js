/* PixelWorld 英文语言包：中文为源语言，切到 EN 时统一在显示层把中文文案翻译成英文。
   做法：静态/动态 DOM 文本与 title / placeholder / aria-label 通过观察器自动翻译（保留中文原文，可随时切回）；
   少量 canvas 文本由 app.js 调用 PW_I18N.t()。 */
(function () {
  'use strict';
  var STORAGE_KEY = 'pw_lang';
  var lang = 'zh';
  try {
    var saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'zh') lang = saved;
    var q = new URLSearchParams(location.search).get('lang');
    if (q === 'en' || q === 'zh') {
      lang = q;
      localStorage.setItem(STORAGE_KEY, lang);
    }
  } catch (e) {
    /* ignore */
  }

  // ---------------- 完整文案（中 → 英） ----------------
  var EXACT = {
    // 顶栏 / 通用
    'PixelWorld · 亿万像素画布': 'PixelWorld · Infinite Pixel Canvas',
    '一亿 × 一亿 的公共像素画布': 'A public 100,000,000 × 100,000,000 pixel canvas',
    '重试': 'Retry',
    '配置后端': 'Backend',
    '登录': 'Log in',
    '注册账号': 'Sign up',
    '登录 / 注册': 'Log in / Sign up',
    '退出': 'Log out',
    '退出登录': 'Log out',
    '退出登录？': 'Log out?',
    '任务': 'Tasks',
    '商店': 'Shop',
    '玩法': 'How to play',
    '取消': 'Cancel',
    '继续': 'Continue',
    '继续冲击': 'Attack anyway',
    '关闭': 'Close',
    '确认操作': 'Confirm',
    '使用': 'Use',
    '购买': 'Buy',
    '购买中…': 'Buying…',
    '已拥有': 'Owned',
    '已解锁': 'Unlocked',
    '未购买': 'Not owned',
    '积分': 'points',
    '价格': 'Price',
    '次数 n': 'Hits n',
    '自选次数': 'Custom hits',
    '随机刷新 · 每日 0 点重置（北京时间）': 'Randomized daily · resets at 00:00 (UTC+8)',
    '按你的选择实时计算': 'Calculated live from your input',
    '输入密码': 'Enter password',
    '暂无记录': 'No records yet',
    '暂时没有可领取的奖励': 'Nothing to claim right now',
    '还没有登录': 'Not logged in',
    '登录后查看': 'Log in to view',

    // 坐标跳转 / 检视器
    '坐标跳转': 'Go to',
    '跳转': 'Go',
    '画布范围 0 ~ 99,999,999 · 拖动平移 · 滚轮缩放': 'Canvas 0 – 99,999,999 · drag to pan · scroll to zoom',
    '把鼠标移到画布上查看像素': 'Hover the canvas to inspect a pixel',
    '空地': 'Empty',
    '点击画布落笔': 'Click the canvas to paint',
    '尚未涂色': 'Not painted',
    '尚未登录。点右上角「登录 / 注册」。': 'Not logged in. Click "Log in / Sign up" at the top right.',
    '永久保护 · 无法被他人修改或擦除': 'Permanent protection · others cannot edit or erase it',
    '护盾 ×': 'Shields ×',
    '屏障 ×': 'Barrier ×',
    '护盾保留': 'Shields kept',
    '屏障保留': 'Barrier kept',

    // 画笔菜单
    '画笔工具': 'Brush tools',
    '绘制': 'Paint',
    '护盾': 'Shield',
    '线画笔': 'Line brush',
    '面画笔': 'Rect brush',
    '线擦除': 'Line erase',
    '面擦除': 'Rect erase',
    '线笔粗细': 'Brush thickness',
    '线画笔 / 线擦除通用（1 ~ 16 格）': 'Shared by line brush & line erase (1–16 cells)',
    '减小粗细': 'Decrease thickness',
    '增大粗细': 'Increase thickness',
    '1 积分/格': '1 pt / cell',
    '1 积分/层': '1 pt / layer',
    '+0.05 积分/格': '+0.05 pts / cell',
    '取消': 'Cancel',
    '点两个对角点框选': 'Click two opposite corners to select',
    '正在使用：': 'Using: ',
    '点击自己的像素生效': 'click your own pixel to apply',

    // 颜色名
    '白': 'White', '黑': 'Black', '灰': 'Gray', '棕': 'Brown', '红': 'Red', '橙': 'Orange', '黄': 'Yellow',
    '黄绿': 'Lime', '绿': 'Green', '青绿': 'Teal', '天蓝': 'Sky blue', '蓝': 'Blue', '靛蓝': 'Indigo',
    '紫': 'Purple', '粉': 'Pink', '玫红': 'Rose', '象牙白': 'Ivory', '炭灰': 'Charcoal', '浅灰': 'Light gray',
    '浅棕': 'Light brown', '淡红': 'Light red', '淡橙': 'Light orange', '淡黄': 'Light yellow',
    '淡黄绿': 'Light lime', '淡绿': 'Light green', '淡青绿': 'Light teal', '淡天蓝': 'Light sky blue',
    '淡蓝': 'Light blue', '淡靛蓝': 'Light indigo', '淡紫': 'Light purple', '淡粉': 'Light pink', '淡玫红': 'Light rose',
    '纯色': 'Pure color', '淡色': 'Light color',

    // 任务栏
    '任务栏': 'Tasks',
    '完成每日任务与成就任务，领取积分奖励': 'Complete daily and achievement tasks to earn points',
    '登录后即可查看任务与奖励': 'Log in to view tasks and rewards',
    '登录后，完成每日任务与成就任务就能领取积分奖励（所有任务都不需要消耗积分）。': 'Log in to earn points from daily and achievement tasks — none of them cost points.',
    '每日任务': 'Daily tasks',
    '成就任务': 'Achievements',
    '正在加载任务…': 'Loading tasks…',
    '领取': 'Claim',
    '领取中…': 'Claiming…',
    '已领取': 'Claimed',
    '进行中': 'In progress',
    '完成': 'Done',
    '每日签到': 'Daily check-in',
    '每日签到 · 连续': 'Daily check-in · streak',
    '初来乍到': 'First Steps',
    '完成第一次每日签到': 'Check in for the first time',
    '常客': 'Regular',
    '累计签到 10 天': 'Check in on 10 days',
    '签到达人': 'Check-in Master',
    '累计签到 50 天': 'Check in on 50 days',
    '三日之约': 'Three-Day Pact',
    '连续签到 3 天': 'Check in 3 days in a row',
    '一周全勤': 'Perfect Week',
    '连续签到 7 天': 'Check in 7 days in a row',
    '月度铁人': 'Iron Month',
    '连续签到 30 天': 'Check in 30 days in a row',
    '驻足片刻': 'A Moment Here',
    '累计在线 10 分钟': 'Spend 10 minutes online in total',
    '沉浸其中': 'Immersed',
    '累计在线 1 小时': 'Spend 1 hour online in total',
    '画布常客': 'Canvas Regular',
    '累计在线 10 小时': 'Spend 10 hours online in total',
    '初探边界': 'First Frontier',
    '探索 10 个新区域': 'Explore 10 new regions',
    '漫游者': 'Wanderer',
    '探索 50 个新区域': 'Explore 50 new regions',
    '像素探险家': 'Pixel Explorer',
    '探索 200 个新区域': 'Explore 200 new regions',
    '色彩收集者': 'Color Collector',
    '在调色盘切换过 8 种颜色': 'Switch between 8 colors in the palette',
    '全色调色盘': 'Full Palette',
    '在调色盘切换过 16 种颜色': 'Switch between 16 colors in the palette',
    '收获满满': 'Bumper Harvest',
    '累计领取 10 次任务奖励': 'Claim task rewards 10 times',
    '奖励猎人': 'Reward Hunter',
    '累计领取 100 次任务奖励': 'Claim task rewards 100 times',
    '连续签到的天数': 'Consecutive check-in days',
    '随机刷新 · 每日 0 点重置（北京时间）': 'Randomized daily · resets at 00:00 (UTC+8)',

    // 商店
    '用积分购买道具，强化你的像素': 'Spend points on items to strengthen your pixels',
    '登录后即可用积分购买道具。': 'Log in to buy items with points.',
    '登录后即可用积分购买道具': 'Log in to buy items with points',
    '商店正在进货，稍后再来看看…': 'The shop is restocking, come back later…',
    '可叠加道具': 'Stackable items',
    '用积分购买，可重复堆叠': 'Buy with points · stack multiple times',
    '一次性道具': 'One-time items',
    '永久解锁': 'Permanent unlock',
    '可叠加购买': 'Stackable',
    '仅能购买一次': 'One-time purchase only',
    '前往使用': 'Use now',
    '去使用': 'Use',
    '防护': 'Blocks',
    '次攻击': ' attacks',
    '可防护 1 次攻击。使用后给自己的像素 +1 层护盾，可叠加购买。': 'Blocks 1 attack. Use it to add +1 shield layer to your own pixel; stackable.',
    '可防护 100 次攻击。使用后给自己的像素 +100 层护盾，可叠加购买。': 'Blocks 100 attacks. Use it to add +100 shield layers to your own pixel; stackable.',
    '可在 1 小时内防护 5000 次攻击。使用后给自己的像素加上屏障，1 小时后自动失效，可叠加购买。': 'Blocks 5,000 attacks within 1 hour. Use it to put a barrier on your pixel; expires after 1 hour; stackable.',
    '仅能购买一次。购买后在「画笔」菜单选择「线画笔」，可调粗细（1~16 格），依次点击两个点画出直线（带实时预览，支持斜线）。': 'One-time purchase. Unlocks "Line brush" in the Brush menu; adjustable thickness (1–16), click two points to draw a line (live preview, diagonals supported).',
    '仅能购买一次。购买后在「画笔」菜单选择「面画笔」，依次点击两个对角点就能画出长方形（带实时预览）。': 'One-time purchase. Unlocks "Rect brush" in the Brush menu; click two opposite corners to draw a rectangle (live preview).',
    '仅能购买一次。购买后在「画笔」菜单选择「面画笔」，依次点击两个对角点就能画出长方形（带实时预览）。': 'One-time purchase. Unlocks "Rect brush" in the Brush menu; click two opposite corners to draw a rectangle (live preview).',
    '护盾': 'Shield',
    '厚护盾': 'Thick shield',
    '屏障': 'Barrier',
    '区域保护': 'Area protection',
    '新手保护卡': 'Newbie protection card',
    '我的保护': 'My protections',
    '点「使用」选择保护方式': 'Click "Use" to choose how to protect',
    '可叠加道具': 'Stackable items',
    '当前积分': 'Points: ',
    '可用积分': 'Available points',
    '可用积分 ': 'Available points ',
    '· 道具使用不消耗积分': ' · using items costs no points',
    '持有 ×': 'Owned ×',
    '价格 = n × max(0.5, 1 − 0.5×√(n/676767))，购买前先填 n（': 'Price = n × max(0.5, 1 − 0.5×√(n/676767)). Enter n first (',
    '可抵挡的攻击次数 n（': 'Number of attacks to block, n (',
    '购买 · ': 'Buy · ',
    '积分/次': ' pts / hit',
    ' 小时': ' h',
    ' 积分': ' pts',
    '护盾 / 厚护盾 / 屏障 点击「使用」后再点击你自己的像素生效；区域保护在「我的保护」里点「使用」选择保护全部像素或框选区域。擦除类工具在「画笔」菜单里，不消耗积分，擦除像素还能获得积分（自己的像素带保护也能擦，保护只挡别人）。': 'Shields / Thick shields / Barriers: click "Use", then click your own pixel to apply. Area protection: click "Use" under "My protections" to protect all your pixels or a selected area. Erasers live in the Brush menu, cost no points, and actually earn points per pixel erased (your own protected pixels can still be erased; protection only blocks others).',
    '提示：护盾 / 厚护盾 / 屏障 点击「使用」后再点击你自己的像素生效；区域保护在「我的保护」里点「使用」选择保护全部像素或框选区域。擦除类工具在「画笔」菜单里，不消耗积分，擦除像素还能获得积分（自己的像素带保护也能擦，保护只挡别人）。': 'Tip: Shields / Thick shields / Barriers: click "Use", then click your own pixel to apply. Area protection: click "Use" under "My protections" to protect all your pixels or a selected area. Erasers live in the Brush menu, cost no points, and earn points per erased pixel (your own protected pixels can still be erased; protection only blocks others).',

    // 登录注册弹窗
    '进入像素世界': 'Enter the Pixel World',
    '用昵称和密码登录；还没有账号就切到「注册」，创建后换设备也能继续玩。': 'Log in with your nickname and password. No account yet? Switch to "Sign up" — your progress follows you across devices.',
    '昵称': 'Nickname',
    '密码': 'Password',
    '确认密码': 'Confirm password',
    '2~16 位中文、字母、数字、_ 或 -': '2–16 chars: letters, digits, Chinese, _ or -',
    '至少 6 位': 'At least 6 characters',
    '再输入一次密码': 'Enter the password again',
    '注册并进入': 'Sign up & play',
    '正在注册…': 'Signing up…',
    '登录中…': 'Logging in…',
    '账号永久有效': 'Accounts never expire',
    '：用昵称和密码登录，像素、积分、道具与护盾永久保留，换设备也能找回。': ': Log in with your nickname and password; pixels, points, items and shields are kept forever, even on a new device.',
    '请记好密码': 'Remember your password',
    '：目前没有找回密码功能，忘记密码将无法再登录这个账号。': ': There is no password recovery yet — if you forget it, you will not be able to log in again.',
    '请输入昵称': 'Enter a nickname',
    '请输入密码': 'Enter a password',
    '两次输入的密码不一致': 'Passwords do not match',
    '密码至少 6 位': 'Password must be at least 6 characters',
    '密码最多 64 位': 'Password must be at most 64 characters',
    '昵称需为 2~16 位中文、字母、数字、下划线或短横线': 'Nickname must be 2–16 Chinese characters, letters, digits, underscores or hyphens',
    '账号创建中，请稍候': 'Creating your account…',
    '昵称或密码不正确': 'Incorrect nickname or password',
    '这个昵称已经被使用了，换一个吧': 'That nickname is already taken — try another one',
    '登录已失效，请重新登录': 'Session expired, please log in again',
    '请先登录': 'Please log in first',
    '操作失败，请重试': 'Something went wrong, please try again',
    '操作有点快，请稍后再试': 'Too fast — please wait a moment',
    '注册太频繁，请稍后再试': 'Too many sign-ups — please try again later',
    '操作太快，被服务器限流了，请稍等几秒再试。': 'Too fast — the server rate-limited this request, please wait a few seconds.',
    '无法连接后端服务器，请检查网络或后端地址': 'Cannot reach the backend server — check your network or backend address',
    '无法连接后端服务，请检查网络连接，或点击「配置后端」检查地址。': 'Cannot reach the backend service. Check your connection or click "Backend" to review the address.',
    '后端返回数据异常': 'Unexpected response from the backend',
    '请求失败（HTTP ': 'Request failed (HTTP ',
    '后端服务暂时出错（HTTP ': 'Backend temporarily unavailable (HTTP ',
    '请稍后再试': 'Please try again later',
    '暂时没有新的像素块内容': 'No new pixel data yet',
    '当前视野内像素块过多，只显示了部分内容，放大后可查看全部': 'Too many pixel chunks in view — only part is shown. Zoom in to see everything.',
    '今日数据库免费额度已用完，请稍后再来。': 'Daily database quota used up — please come back later.',
    '浏览器禁止保存本地设置': 'The browser blocked local storage',
    '后端地址已保存，正在重新连接…': 'Backend address saved, reconnecting…',
    '后端地址需以 http:// 或 https:// 开头': 'Backend address must start with http:// or https://',
    '当前生效的后端地址：': 'Current backend address: ',
    '同源（留空）': 'Same origin (empty)',
    '保存并重连': 'Save & reconnect',
    '后端服务器设置': 'Backend server settings',

    // 玩法说明
    '怎么玩': 'How to play',
    '这里没有管理员，只有一套对所有人生效的积分与护盾规则。': 'No admins here — just one set of point and shield rules that applies to everyone.',
    '查看规则': 'View rules',
    '尚未登录。': 'Not logged in.',

    // 确认 / 保护弹窗
    '使用区域保护': 'Use protection',
    '使用新手保护卡': 'Use newbie protection card',
    '请选择保护方式：': 'Choose how to protect:',
    '保护我当前的所有像素': 'Protect all my pixels',
    '在画布上框选一个矩形区域': 'Select a rectangle on the canvas',
    '生效后持续 5 小时，共抵挡对应次数的攻击；被挡下的修改颜色不变，仍扣攻击者积分。区域保护会在地图上显示蓝色虚线框。': 'Lasts 5 hours and blocks the listed number of attacks; blocked edits leave colors unchanged but still cost the attacker points. Active areas show a blue dashed outline on the map.',
    '整个画布': 'Whole canvas',
    '全部像素': 'All pixels',
    '矩形区域': 'Rectangle',

    // 动态提示的完整短句
    '已覆盖并占领该像素': 'Captured and took over the pixel',
    '已改色': 'Color changed',
    '已绘制': 'Painted',
    '已取消框选保护区域': 'Area selection cancelled',
    '这里没有可擦除的像素': 'Nothing to erase here',
    '这里还没有像素，先用「绘制」工具涂一格': 'No pixel here yet — paint one with the Brush tool first',
    '这里还没有像素，先用「绘制」工具涂一格吧': 'No pixel here yet — paint one with the Brush tool first',
    '这个像素已经是该颜色了（未扣积分）': 'This pixel already has that color (no points charged)',
    '这些像素都已经是该颜色了（未扣积分）': 'All these pixels already have that color (no points charged)',
    '这个像素已经是该颜色了': 'This pixel already has that color',
    '这些像素都已经是该颜色了': 'All these pixels already have that color',
    '这些像素受永久保护，无法修改': 'These pixels are permanently protected and cannot be changed',
    '这个像素受永久保护，无法修改': 'This pixel is permanently protected and cannot be changed',
    '先登录，就能落下像素了': 'Log in first to place pixels',
    '先登录，才能加护盾': 'Log in first to add shields',
    '只能给自己的像素使用道具': 'You can only use items on your own pixels',
    '只能给自己的像素加护盾': 'You can only shield your own pixels',
    '点击画布落笔': 'Click the canvas to paint',
    '已退出登录，欢迎随时回来': 'Logged out — come back anytime',
    '已退出登录': 'Logged out',
    '这里还没有像素，先用「绘制」工具涂一格吧': 'No pixel here yet — paint one with the Brush tool first',
    '这是你自己的像素，已经是所选颜色（点击不扣分）': 'This is your own pixel and already the selected color (no points charged)',
    '已经是你想要的颜色了（点击不扣分）': 'Already the color you want (no points charged)',
    '这片区域还是空的 —— 点击画布，落下第一颗像素': 'This area is empty — click the canvas to place the first pixel',
    '这片区域还是空的 —— 登录后点击画布，落下第一颗像素': 'This area is empty — log in and click the canvas to place the first pixel',
    '点击画布绘制当前颜色（': 'Click the canvas to paint with the current color (',
    '积分 / 格）· 拖动平移 · 滚轮缩放': ' pts / cell) · drag to pan · scroll to zoom',
    '没有找到这张未使用的保护券': 'Unused protection voucher not found',
    '背包里没有这个道具，先去商店购买': 'You do not own this item — buy one in the Shop first',
    '「': '"', '」': '"',
    '（Esc / 右键取消）': ' (Esc / right-click to cancel)',
    '· 再次点击执行': ' · click again to apply',
    '· 再次点击绘制': ' · click again to paint',
    '· 再次点击确认': ' · click again to confirm',
    '已用完，可在商店继续购买（Esc 取消）': ' is used up — buy more in the Shop (Esc to cancel)',
    '正在使用「': 'Using "',
    '」×': '" ×',
    '：点击自己的像素生效（Esc 取消）': ': click your own pixel to apply (Esc to cancel)',
    '正在使用「': 'Using "',
    '」，先点画布或商店里的「使用」按钮': '" — click "Use" in the canvas or Shop first',
    '已选中「': 'Selected "',
    '点击你自己的像素使用（Esc 取消）': 'click your own pixel to use it (Esc to cancel)',
    '：点击自己的像素生效': ': click your own pixel to apply',
    '（Esc 取消）': ' (Esc to cancel)',
    '通关暗号？': 'Password?',
    '点右上角「登录 / 注册」': 'Click "Log in / Sign up" at the top right',
    '登录后可用': 'Log in to use',
    '登录后使用道具': 'Log in to use items',
    '尚未购买': 'Not owned yet',
    '前往商店（200 积分）': 'Go to Shop (200 pts)',
    '前往商店（400 积分）': 'Go to Shop (400 pts)',
    '点击前往商店（200 积分）': 'Click to open Shop (200 pts)',
    '点击前往商店（400 积分）': 'Click to open Shop (400 pts)',
    '先在商店购买线画笔（200 积分）': 'Buy the Line brush in the Shop first (200 pts)',
    '先在商店购买面画笔（400 积分）': 'Buy the Rect brush in the Shop first (400 pts)',
    '线画笔：尚未购买，前往商店（200 积分）': 'Line brush: not owned — go to Shop (200 pts)',
    '线画笔：尚未购买，点击前往商店（200 积分）': 'Line brush: not owned — click to open Shop (200 pts)',
    '面画笔：尚未购买，前往商店（400 积分）': 'Rect brush: not owned — go to Shop (400 pts)',
    '面画笔：尚未购买，点击前往商店（400 积分）': 'Rect brush: not owned — click to open Shop (400 pts)',
    '线画笔：粗细 1~16 格，依次点击两个点画出直线（带实时预览，支持斜线）': 'Line brush: thickness 1–16, click two points to draw a line (live preview, diagonals supported)',
    '面画笔：依次点击两个对角点画出长方形（带实时预览，最多 4096 格）': 'Rect brush: click two opposite corners to draw a rectangle (live preview, up to 4096 cells)',
    '线画笔已就绪：可调整粗细，依次点击两个点画出直线（带实时预览）': 'Line brush ready: adjust thickness, click two points to draw a line (live preview)',
    '面画笔已就绪：依次点击两个对角点画出长方形（带实时预览）': 'Rect brush ready: click two opposite corners to draw a rectangle (live preview)',
    '线画笔已解锁：在「画笔」菜单选择「线画笔」，可调粗细': 'Line brush unlocked: pick "Line brush" in the Brush menu; thickness adjustable',
    '面画笔已解锁：在「画笔」菜单选择「面画笔」画长方形': 'Rect brush unlocked: pick "Rect brush" in the Brush menu to draw rectangles',
    '未购买': 'Not owned',
    '已解锁': 'Unlocked',
    '取消': 'Cancel',
    '提示：登录后可保存进度': 'Tip: log in to save your progress',
    '商店': 'Shop',
    '购买': 'Buy',
    '登录后即可用积分购买道具': 'Log in to buy items with points',
    '当前积分': 'Points: ',
    '· 道具使用不消耗积分': ' · using items costs no points',
    '购买 · ': 'Buy · ',
    ' 积分': ' pts',
    ' 积分/次': ' pts/hit',
    '共 ': 'for ',
    ' 小时': ' h',
    ' 层': ' layers',
    ' 个': '',
    ' 次': ' hits',
    ' 格': ' cells',
    ' 秒': ' s',
    ' 分': ' min',
    '当前 ': 'currently ',
    '当前积分 ': 'Points: ',
    '可用积分 ': 'Available: ',
    '积分 ': 'points ',

    // 新手保护卡 / 提示
    '新手活动': 'Newbie event',
    '永久保护': 'Permanent protection',
    '全体保护': 'Global protection',
    '区域保护': 'Area protection',
    '生效中保护': 'Active protections',
    '区域保护券': 'Area protection vouchers',
    '生效中保护×': 'Active ×',
    '区域保护券×': 'Vouchers ×',

    // 补充静态文案
    ' · 已用完': ' · used up',
    '6~64 位，建议字母 + 数字': '6–64 characters; letters + digits recommended',
    '任务栏：完成任务领取积分奖励': 'Tasks: complete tasks to earn points',
    '区域保护选区': 'Area protection selection',
    '即将 +1': '+1 soon',
    '可用积分 ': 'Available points ',
    '商店：用积分购买护盾、屏障、线画笔等道具': 'Shop: spend points on shields, barriers, brushes and more',
    '填写次数 n': 'Enter hits n',
    '已画线': 'Line drawn',
    '已画矩形': 'Rectangle drawn',
    '把鼠标移到对角点预览保护框 · Esc / 右键取消': 'Move the mouse to preview the protection box · Esc / right-click to cancel',
    '护盾工具：登录后，点击自己的像素加护盾（1 积分 / 层）': 'Shield tool: log in, then click your own pixel to add a shield (1 pt / layer)',
    '点击自己的像素加 1 层护盾（': 'Click your own pixel to add 1 shield layer (',
    '算了': 'Never mind',
    '绘制工具：登录后，点击画布落下像素（1 积分 / 格）': 'Paint tool: log in, then click the canvas to place a pixel (1 pt / cell)',
    '退出后会回到未登录状态；像素、积分、道具和护盾都保留在这个账号里，之后随时可以用昵称和密码重新登录。': 'Logging out returns to guest mode; your pixels, points, items and shields stay in this account — just log back in with your nickname and password anytime.',
    '（你）': ' (you)',
    '数据保存在本机后端（Node.js + SQLite），通过 SakuraFrp 内网穿透发布到': 'Data lives in the local backend (Node.js + SQLite), published via SakuraFrp to',
    '。这里一般留空（使用当前站点同源），只在调试时临时切换后端地址。': '. Leave this empty normally (same origin); only switch the backend temporarily for debugging.',
    '区域保护券×': 'Vouchers ×',
    '生效中保护×': 'Active ×',
    '区域保护 剩 ': 'Area protection · ',
    ' 次': ' hits',
    ' 小时': ' h',
    ' 分钟': ' min',
    '积分不足，稍等片刻会自动恢复': 'Not enough points — they regenerate automatically in a moment',
    '数据保存': 'Data storage',
  };

  // 长句片段优先替换（在规则和零碎词组之前，避免被逐词翻译拆坏）
  var PRE = [
    ['使用后可保护「你当前拥有的全部像素」或「在画布上框选的矩形区域」', 'Protects "all pixels you currently own" or "a rectangle selected on the canvas" for'],
    ['小时，期间共抵挡 n 次攻击（护盾/屏障之后的新外层，优先消耗）。', ' hours, blocking n attacks (an outer layer after shields/barrier, used first).'],
    ['价格 = n × max(0.5, 1 − 0.5×√(n/676767))，购买前先填 n', 'Price = n × max(0.5, 1 − 0.5×√(n/676767)); enter n first'],
    ['数据保存在本机后端（Node.js + SQLite），通过 SakuraFrp 内网穿透发布到', 'Data lives in the local backend (Node.js + SQLite), published via SakuraFrp to'],
    ['。这里一般留空（使用当前站点同源），只在调试时临时切换后端地址。', '. Leave this empty normally (same origin); only switch the backend temporarily for debugging.'],
    ['退出后会回到未登录状态；像素、积分、道具和护盾都保留在这个账号里，之后随时可以用昵称和密码重新登录。', 'Logging out returns to guest mode; your pixels, points, items and shields stay in this account — just log back in with your nickname and password anytime.'],
  ];

  // ---------------- 动态模板规则（正则 → 英文） ----------------
  var RULES = [
    // 注册/登录
    [/^账号「(.+?)」注册成功，你的编号是 (UID\d+)，赠送 (\d+) 积分，并获赠 (\d+) 张 (\d+) 小时(.+?)（每张可抵挡 ([\d,]+) 次）！$/, 'Account "$1" created! Your ID is $2. You got $3 points plus $4 × $5-hour $6 (blocks $7 attacks each)!'],
    [/^账号「(.+?)」注册成功，你的编号是 (UID\d+)，赠送 (\d+) 积分！$/, 'Account "$1" created! Your ID is $2. You got $3 points!'],
    [/^账号「(.+?)」注册成功，赠送 (\d+) 积分！$/, 'Account "$1" created! You got $2 points!'],
    [/^欢迎回来，(.+?)！$/, 'Welcome back, $1!'],
    [/，你的编号是 (UID\d+)/, ', your ID is $1'],
    [/，并获赠 (\d+) 张 (\d+) 小时(.+?)（每张可抵挡 ([\d,]+) 次）/, ', plus $1 × $2-hour $3 (blocks $4 attacks each)'],
    [/，赠送 (\d+) 积分/, ', you got $1 points'],

    // 任务提示
    [/^已领取「(.+?)」，积分达到上限，实际到账 (\d+) 积分$/, 'Claimed "$1" — points are at the cap, $2 credited'],
    [/^已领取「(.+?)」\+([\d.]+) 积分$/, 'Claimed "$1" +$2 points'],
    [/^已领取「(.+?)」$/, 'Claimed "$1"'],
    [/今日已连续签到 (\d+) 天，明天签到可得 (\d+) 积分/, 'Checked in $1 days in a row — tomorrow brings $2 points'],
    [/连续签到奖励递增：今天 \+(\d+)，明天 \+(\d+)（最高 \+(\d+)）/, 'Streak rewards grow: +$1 today, +$2 tomorrow (max +$3)'],
    [/^每日在线 (\d+) 分钟$/, 'Daily online: $1 min'],
    [/^每日探索 (\d+) 个新区域$/, 'Explore $1 new regions'],
    [/^每日观察 (\d+) 个像素$/, 'Inspect $1 pixels'],
    [/^每日调色 (\d+) 种颜色$/, 'Try $1 palette colors'],
    [/^每日签到 · 连续 (\d+) 天$/, 'Daily check-in · $1-day streak'],
    [/今天在画布停留累计 (\d+) 分钟（切到后台不计时，不需要消耗积分）/, 'Stay on the canvas for $1 minutes today (background time does not count; costs no points)'],
    [/今天把视野移动到 (\d+) 个从未去过的新区域（平移或坐标跳转都算，不需要消耗积分）/, 'Move your view to $1 new regions today (panning or jumping both count; costs no points)'],
    [/今天把鼠标移到 (\d+) 个不同像素上查看信息（不需要消耗积分）/, 'Hover over $1 different pixels to inspect them today (costs no points)'],
    [/今天在调色盘切换 (\d+) 种不同的颜色（不需要落笔，不消耗积分）/, 'Switch between $1 different palette colors today (no painting needed; costs no points)'],
    [/^完成每日任务与成就任务，领取积分奖励（都不用花积分）$/, 'Complete daily and achievement tasks to earn points (none cost points)'],
    [/^有 (\d+) 个奖励可以领取 · 每日任务每天随机刷新（北京时间 0 点）$/, '$1 rewards ready to claim · daily tasks are randomized every day (resets 00:00 UTC+8)'],
    [/^已领取 (\d+) \/ (\d+)$/, 'Claimed $1 / $2'],
    [/^(\d+) \/ (\d+)$/, '$1 / $2'],

    // 账号信息
    [/^账号 (UID\d+) · /, 'Account $1 · '],
    [/^账号( · UID\d+)? · 可用昵称和密码在任意设备登录$/, 'Account$1 · log in with nickname & password on any device'],

    // 购买 / 使用 / 保护
    [/^已购买「(.+?)」×1（可抵挡 ([\d,]+) 次，-([\d.]+) 积分）。在「我的保护」里点「使用」选择保护方式$/, 'Bought "$1" ×1 (blocks $2 attacks, -$3 pts). Click "Use" under My protections to choose how to protect'],
    [/^已购买「(.+?)」×1（可抵挡 ([\d,]+) 次）。在「我的保护」里点「使用」选择保护方式$/, 'Bought "$1" ×1 (blocks $2 attacks). Click "Use" under My protections to choose how to protect'],
    [/^已购买「(.+?)」×1（-([\d.]+) 积分）$/, 'Bought "$1" ×1 (-$2 pts)'],
    [/^已购买「(.+?)」×1$/, 'Bought "$1" ×1'],
    [/^已开启(.+?)：你的所有像素 (\d+) 小时内受保护，可抵挡 ([\d,]+) 次攻击$/, '$1 activated: all your pixels are protected for $2 hours and can block $3 attacks'],
    [/^已开启(.+?)区域保护：\((\d+), (\d+)\) ~ \((\d+), (\d+)\)，(\d+) 小时内可抵挡 ([\d,]+) 次攻击$/, '$1 area activated: ($2, $3) ~ ($4, $5), blocks $6 attacks within $7 hours'],
    [/^已开启区域保护：\((\d+), (\d+)\) ~ \((\d+), (\d+)\)，可抵挡 ([\d,]+) 次攻击$/, 'Area protection activated: ($1, $2) ~ ($3, $4), blocks $5 attacks'],
    [/^这张「(.+?)」可抵挡 ([\d,]+) 次攻击，生效后持续 (\d+(?:\.\d+)?) 小时。请选择保护方式：$/, 'This "$1" blocks $2 attacks and lasts $3 hours once activated. Choose how to protect:'],
    [/^可抵挡 ([\d,]+) 次 · 生效后持续 (\d+) 小时$/, 'Blocks $1 attacks · lasts $2 h when active'],
    [/^剩余 ([\d,]+) 次 · (\d+) 分钟后失效$/, '$1 hits left · expires in $2 min'],
    [/^(.+?) · 全体保护（生效中）$/, '$1 · Global protection (active)'],
    [/^(.+?) · 区域保护（生效中）$/, '$1 · Area protection (active)'],
    [/^(.+?)（未使用）$/, '$1 (unused)'],
    [/^框选保护区域：点击第一个对角点（可抵挡 ([\d,]+) 次 · (\d+(?:\.\d+)?) 小时 · Esc \/ 右键取消）$/, 'Select protection area: click the first corner (blocks $1 attacks · $2 h · Esc / right-click to cancel)'],
    [/^保护选区：(\d+) × (\d+) = ([\d,]+) 格 · \((\d+), (\d+)\) → \((\d+), (\d+)\) · 再次点击确认$/, 'Protection area: $1 × $2 = $3 cells · ($4, $5) → ($6, $7) · click again to confirm'],
    [/^正在框选(.+?)区域（可抵挡 ([\d,]+) 次 · (\d+(?:\.\d+)?) 小时）：点两个对角点$/, 'Selecting $1 area (blocks $2 attacks · $3 h): click two opposite corners'],
    [/^区域保护选区：从商店「我的保护」里点「使用」进入$/, 'Protection area selection: click "Use" under My protections in the Shop'],
    [/^点两个对角点$/, 'Click two opposite corners'],
    [/^在画布上依次点击两个对角点，框选要保护的区域（Esc \/ 右键取消）$/, 'Click two opposite corners on the canvas to select the area to protect (Esc / right-click to cancel)'],
    [/^保护次数 n 需为 (\d+) ~ ([\d,]+) 之间的整数$/, 'Hits n must be an integer between $1 and $2'],
    [/^请输入 (\d+) ~ ([\d,]+) 之间的整数次数 n$/, 'Enter an integer n between $1 and $2'],
    [/^请输入 0 ~ ([\d,]+) 之间的整数坐标$/, 'Enter integer coordinates between 0 and $1'],
    [/^n = ([\d,]+) → 单价 ([\d.]+) 积分\/次 · 共 (\d+) 小时$/, 'n = $1 → $2 pts/hit · lasts $3 h'],
    [/^n = ([\d,]+) → 单价 ([\d.]+) 积分\/次 · 共 (\d+) 小时$/, 'n = $1 → $2 pts/hit · lasts $3 h'],
    [/^已跳转到 \((\d+), (\d+)\)$/, 'Jumped to ($1, $2)'],

    // 绘制 / 擦除 / 护盾
    [/^已绘制（-([\d.]+) 积分）$/, 'Painted (-$1 pts)'],
    [/^已绘制$/, 'Painted'],
    [/^已改色（-([\d.]+) 积分）$/, 'Color changed (-$1 pts)'],
    [/^已覆盖并占领该像素（-([\d.]+) 积分）$/, 'Captured the pixel (-$1 pts)'],
    [/^（-([\d.]+) 积分）$/, ' (-$1 pts)'],
    [/^护盾 \+1，当前 (\d+) 层（-([\d.]+) 积分）$/, 'Shield +1, now $1 layers (-$2 pts)'],
    [/^护盾 \+1，当前 (\d+) 层$/, 'Shield +1, now $1 layers'],
    [/^已使用「(.+?)」：这个像素护盾 \+(\d+)（当前 (\d+) 层）$/, 'Used "$1": +$2 shield layers on this pixel (now $3)'],
    [/^已使用「屏障」：这个像素 1 小时内可防护 ([\d,]+) 次攻击$/, 'Used Barrier: this pixel can block $1 attacks within 1 hour'],
    [/^已擦除 ([\d,]+) 格$/, 'Erased $1 cells'],
    [/^\+([\d.]+) 积分$/, '+$1 pts'],
    [/^([\d,]+) 格受保护跳过$/, '$1 protected cells skipped'],
    [/^积分已达上限$/, 'Points are at the cap'],
    [/^已画线：([\d,]+) 格$/, 'Line drawn: $1 cells'],
    [/^已画矩形：([\d,]+) 格$/, 'Rectangle drawn: $1 cells'],
    [/^跳过 ([\d,]+) 格同色$/, 'skipped $1 same-color cells'],
    [/^([\d,]+) 格被护盾\/屏障\/保护挡下$/, '$1 cells blocked by shields/barriers/protection'],
    [/^擦除预览：可擦除 ([\d,]+) 格（\+([\d.]+) 积分）$/, 'Erase preview: $1 cells erasable (+$2 pts)'],
    [/^擦除预览：([\d,]+) 格都是空地 · 点击无效果$/, 'Erase preview: all $1 cells are empty · nothing happens'],
    [/^([\d,]+) 格受保护无法擦除$/, '$1 protected cells cannot be erased'],
    [/^([\d,]+) 格空地$/, '$1 empty cells'],
    [/^([\d,]+) 格受永久保护无法擦除$/, '$1 permanently protected cells cannot be erased'],
    [/^没有可擦除的像素：(\d+) 格受保护（护盾\/屏障\/保护）$/, 'Nothing to erase: $1 cells are protected (shield/barrier/protection)'],
    [/^这些像素受永久保护，无法修改$/, 'These pixels are permanently protected and cannot be changed'],

    // 预览 / 工具提示
    [/^预览：([\d,]+) 格都已是目标颜色，点击也不扣分（Esc \/ 右键取消）$/, 'Preview: all $1 cells already have the target color — no points charged (Esc / right-click to cancel)'],
    [/^预览：([\d,]+) 格受永久保护无法修改（Esc \/ 右键取消）$/, 'Preview: $1 cells are permanently protected and cannot be changed (Esc / right-click to cancel)'],
    [/^(.+?)预览：([\d,]+) 格 · 消耗 ([\d.]+) 积分（跳过 ([\d,]+) 格同色） · ([\d,]+) 格会被护盾\/屏障\/保护挡下 · 再次点击绘制$/, '$1 preview: $2 cells · costs $3 pts (skipping $4 same-color) · $5 cells blocked by shields/barriers/protection · click again to paint'],
    [/^(.+?)预览：([\d,]+) 格 · 消耗 ([\d.]+) 积分 · 再次点击绘制$/, '$1 preview: $2 cells · costs $3 pts · click again to paint'],
    [/^(.+?)预览：([\d,]+) 格 · 消耗 ([\d.]+) 积分 · ([\d,]+) 格永久保护（跳过） · 再次点击绘制$/, '$1 preview: $2 cells · costs $3 pts · $4 permanently protected (skipped) · click again to paint'],
    [/^(.+?)大范围预览：([\d,]+) 格（最多 \+([\d.]+) 积分；受保护\/空地跳过，以实际结算为准） · 再次点击执行$/, '$1 large preview: $2 cells (up to +$3 pts; protected/empty cells skipped, final result is server-side) · click again to apply'],
    [/^(.+?)大范围预览：([\d,]+) 格（约 ([\d.]+) 积分；同色\/受保护跳过，以实际结算为准） · 再次点击绘制$/, '$1 large preview: $2 cells (~$3 pts; same-color/protected skipped, final result is server-side) · click again to paint'],
    [/^(.+?)：点击画布选择起点 · 擦除每个 \+([\d.]+) 积分（不消耗积分）· 自己的像素有保护也能擦 · 别人受保护的像素擦不掉 · Esc \/ 右键取消$/, '$1: click the canvas to set the start · +$2 pts per erased cell (no cost) · your own protected pixels can be erased · others\' protected pixels cannot · Esc / right-click to cancel'],
    [/^(.+?)：点击画布选择起点 · 每格 (\d+) 积分 · 最长 (\d+) 格 · Esc \/ 右键取消$/, '$1: click the canvas to set the start · $2 pts/cell · up to $3 cells long · Esc / right-click to cancel'],
    [/^(.+?)：点击画布选择起点 · 每格 (\d+) 积分 · 最多 ([\d,]+) 格 · Esc \/ 右键取消$/, '$1: click the canvas to set the start · $2 pts/cell · up to $3 cells · Esc / right-click to cancel'],
    [/^(.+?)：把鼠标移到终点位置预览 · Esc \/ 右键取消$/, '$1: move the mouse to preview the end point · Esc / right-click to cancel'],
    [/^(.+?)：把鼠标移到对角点预览保护框 · Esc \/ 右键取消$/, '$1: move the mouse to preview the protection box · Esc / right-click to cancel'],
    [/^(.+?)：登录后可用$/, '$1: log in to use'],
    [/^(.+?)：未购买，点击前往商店（(\d+) 积分）$/, '$1: not owned — click to open Shop ($2 pts)'],
    [/^(.+?)：尚未购买，点击前往商店（(\d+) 积分）$/, '$1: not owned — click to open Shop ($2 pts)'],
    [/^(.+?)尚未购买：在商店花 ([\d]+) 积分解锁后即可使用$/, '$1 not owned: unlock it in the Shop for $2 pts'],
    [/^粗细 (\d+) · ([\d.]+) 积分\/格$/, 'Thickness $1 · $2 pts/cell'],
    [/^粗细 (\d+) · \+([\d.]+) 积分\/格$/, 'Thickness $1 · +$2 pts/cell'],
    [/^([\d.]+) 积分\/格$/, '$1 pts/cell'],
    [/^\+([\d.]+) 积分\/格$/, '+$1 pts/cell'],
    [/^([\d.]+) 积分\/层$/, '$1 pts/layer'],
    [/^道具使用中$/, 'Item active'],
    [/^(-\d+) 积分$/, '$1 pts'],
    [/^\+(.+) 积分$/, '+$1 pts'],
    [/^(\d+) 积分\/格$/, '$1 pts/cell'],
    [/^(\d+) 积分 \/ 层$/, '$1 pts / layer'],

    // 单点点击确认 / 状态提示
    [/^它属于 (.+?)，正在被(.+?)覆盖（剩余 ([\d,]+) 次）。\n\n继续会消耗你 (\d+) 积分并消耗 1 次保护，像素颜色不会改变。$/, 'Owned by $1, covered by $2 ($3 hits left).\n\nContinuing costs $4 points and consumes 1 hit of protection; the pixel color will not change.'],
    [/^它属于 (.+?)，正在被(.+?)覆盖（剩余 ([\d,]+) 次）。\n\n继续会消耗 1 次保护，像素颜色不会改变。$/, 'Owned by $1, covered by $2 ($3 hits left).\n\nContinuing consumes 1 hit of protection; the pixel color will not change.'],
    [/^它属于 (.+?)，屏障正在生效（剩余 (\d+) 次防护，约 (\d+) 分钟后失效）。\n\n继续会消耗你 (\d+) 积分并消耗 1 次屏障防护，像素颜色不会改变。$/, 'Owned by $1. Barrier active ($2 hits left, expires in ~$3 min).\n\nContinuing costs $4 points and consumes 1 barrier hit; the pixel color will not change.'],
    [/^它属于 (.+?)，屏障正在生效（剩余 (\d+) 次防护，约 (\d+) 分钟后失效）。\n\n继续会消耗 1 次屏障防护，像素颜色不会改变。$/, 'Owned by $1. Barrier active ($2 hits left, expires in ~$3 min).\n\nContinuing consumes 1 barrier hit; the pixel color will not change.'],
    [/^它属于 (.+?)，目前有 (\d+) 层护盾。\n\n继续会消耗你 (\d+) 积分并击破 1 层护盾，但像素颜色不会改变；护盾耗尽后才能覆盖。$/, 'Owned by $1 with $2 shield layers.\n\nContinuing costs $3 points and breaks 1 shield layer; the pixel color will not change. It can only be captured once shields are gone.'],
    [/^它属于 (.+?)，目前有 (\d+) 层护盾。\n\n继续会击破 1 层护盾，但像素颜色不会改变；护盾耗尽后才能覆盖。$/, 'Owned by $1 with $2 shield layers.\n\nContinuing breaks 1 shield layer; the pixel color will not change. It can only be captured once shields are gone.'],
    [/^这个像素有(.+?)$/, 'This pixel has $1'],
    [/^这个像素有屏障$/, 'This pixel has a barrier'],
    [/^这个像素有护盾$/, 'This pixel has shields'],
    [/^消耗 (\d+) 积分冲击$/, 'Attack (-$1 pts)'],
    [/^继续冲击$/, 'Attack anyway'],
    [/^点击使用「(.+?)」：这个像素 \+(\d+) 层护盾（当前 (\d+) 层，不消耗积分）$/, 'Click to use "$1": +$2 shield layers on this pixel (currently $3; costs no points)'],
    [/^点击使用「(.+?)」：1 小时内防护 ([\d,]+) 次攻击（当前持有 (\d+) 个，不消耗积分）$/, 'Click to use "$1": blocks $2 attacks for 1 hour ($3 owned; costs no points)'],
    [/^点击加 1 层护盾（当前 (\d+) 层，消耗 (\d+) 积分）$/, 'Click to add 1 shield layer (currently $1; costs $2 points)'],
    [/^自己的像素 · 改色消耗 (\d+) 积分(.*)$/, 'Your pixel · recolor costs $1 points$2'],
    [/^无护盾 · 点击将覆盖并占领该像素（(\d+) 积分）$/, 'No shield · click to capture this pixel ($1 pts)'],
    [/^护盾阻挡：点击将消耗 (\d+) 积分并击破 1 层（颜色不变）$/, 'Shield blocks: click costs $1 points and breaks 1 layer (color unchanged)'],
    [/^屏障阻挡：点击将消耗 (\d+) 积分，剩余防护次数 -1（颜色不变）$/, 'Barrier blocks: click costs $1 points and uses 1 barrier hit (color unchanged)'],
    [/^保护阻挡（(.+?) 剩 ([\d,]+) 次）：点击将消耗 (\d+) 积分并消耗 1 次保护（颜色不变）$/, 'Protection blocks ($1, $2 left): click costs $3 points and uses 1 protection hit (color unchanged)'],
    [/^空地 · 点击用当前颜色绘制（(\d+) 积分）$/, 'Empty · click to paint with the current color ($1 pts)'],
    [/^点击画布绘制当前颜色（(\d+) 积分 \/ 格）· 拖动平移 · 滚轮缩放$/, 'Click the canvas to paint the current color ($1 pts/cell) · drag to pan · scroll to zoom'],
    [/^点击画布落笔 · 当前 ([^·]+) · (\d+) 积分 \/ 格$/, 'Click to paint · current color $1 · $2 pts/cell'],
    [/^(\d+) 层护盾 · 屏障 (\d+) 次$/, '$1 shield layers · barrier $2 hits'],
    [/^(\d+) 层护盾$/, '$1 shield layers'],

    // 服务器错误 / 状态
    [/^积分不足：「(.+?)」n=(\d+) 需要 ([\d.]+) 积分，当前只有 ([\d.]+) 积分$/, 'Not enough points: "$1" n=$2 costs $3 points, you only have $4'],
    [/^积分不足：n=(\d+) 需要 ([\d.]+) 积分，当前只有 ([\d.]+) 积分$/, 'Not enough points: n=$1 costs $2 points, you only have $3'],
    [/^积分不足：这次(直线|矩形)需要 ([\d.]+) 积分，当前只有 ([\d.]+) 积分$/, 'Not enough points: this $1 costs $2 points, you only have $3'],
    [/^积分不足：购买「(.+?)」需要 ([\d.]+) 积分$/, 'Not enough points: "$1" costs $2 points'],
    [/^积分不足，购买「(.+?)」需要 ([\d.]+) 积分$/, 'Not enough points: "$1" costs $2 points'],
    [/^积分不足，稍等片刻会自动恢复$/, 'Not enough points — they regenerate automatically in a moment'],
    [/^积分已达上限 ([\d,]+)，先花掉一些再领取吧$/, 'Points are at the cap ($1) — spend some before claiming'],
    [/^积分会随时间自动恢复（上限 ([\d,]+)），可在任务栏领取任务奖励，在商店购买道具$/, 'Points regenerate over time (cap $1); claim task rewards in Tasks and buy items in the Shop'],
    [/^需要先在商店购买(.+?)$/, 'Buy $1 in the Shop first'],
    [/^这条线（粗细 (\d+)）覆盖 (\d+) 格，最多 (\d+) 格，请缩短直线或调小粗细$/, 'This line (thickness $1) covers $2 cells; the limit is $3. Shorten the line or reduce thickness.'],
    [/^直线太长（(\d+) 格），最多 (\d+) 格$/, 'Line too long ($1 cells); the limit is $2'],
    [/^矩形 (\d+)×(\d+) = (\d+) 格，超过上限 ([\d,]+) 格$/, 'Rectangle $1×$2 = $3 cells exceeds the limit of $4'],
    [/^矩形 (\d+)×(\d+) = (\d+) 格，最多 (\d+) 格$/, 'Rectangle $1×$2 = $3 cells; the limit is $4'],
    [/^直线长 (\d+) 格，超过上限 (\d+) 格$/, 'Line length $1 cells exceeds the limit of $2'],
    [/^这条线（粗细 (\d+)）覆盖 (\d+) 格，超过上限 (\d+) 格$/, 'This line (thickness $1) covers $2 cells, exceeding the limit of $3'],
    [/^保护次数 n 必须是 (\d+) ~ ([\d,]+) 之间的整数$/, 'Hits n must be an integer between $1 and $2'],
    [/^一次最多请求 (\d+) 个区块$/, 'At most $1 chunks per request'],
    [/^坐标必须是 0 ~ (\d+) 之间的整数$/, 'Coordinates must be integers between 0 and $1'],
    [/^粗细必须是 1 ~ (\d+) 之间的整数$/, 'Thickness must be an integer between 1 and $1'],
    [/^这个奖励已经领取过了$/, 'This reward was already claimed'],
    [/^这个道具只能购买一次，你已经拥有了$/, 'This item can only be bought once — you already own it'],
    [/^这个保护道具已经使用过了$/, 'This protection item has already been used'],
    [/^没有找到这个保护道具$/, 'Protection item not found'],
    [/^没有找到这张未使用的保护券$/, 'Unused protection voucher not found'],
    [/^道具不存在$/, 'Item not found'],
    [/^任务不存在$/, 'Task not found'],
    [/^任务还没完成，继续加油$/, 'Task not finished yet — keep going'],
    [/^这个道具在工具栏中使用，不需要点像素$/, 'Use this item from the toolbar — no pixel click needed'],
    [/^这里还没有像素，先绘制一个再使用道具吧$/, 'No pixel here yet — paint one before using an item'],
    [/^这里还没有像素，先绘制一个再保护吧$/, 'No pixel here yet — paint one before protecting it'],
    [/^保护道具参数无效$/, 'Invalid protection item parameters'],
    [/^请选择保护方式：自己全部像素或选定区域$/, 'Choose how to protect: all your pixels or a selected area'],
    [/^擦除形状无效（line 或 rect）$/, 'Invalid erase shape (line or rect)'],
    [/^画笔形状无效$/, 'Invalid brush shape'],
    [/^无效的颜色$/, 'Invalid color'],
    [/^无效的颜色$/, 'Invalid color'],
    [/^请求参数无效$/, 'Invalid request parameters'],
    [/^账号编号已分配完，暂时无法注册新账号$/, 'All account IDs are used up — registration is temporarily closed'],
    [/^账号「(.+?)」注册成功/,'Account "$1" created'],
    [/^这里还没有像素，先用「绘制」工具涂一格吧$/, 'No pixel here yet — paint one with the Brush tool first'],
    [/^正在使用「(.+?)」×(\d+)：点击自己的像素生效（Esc 取消）$/, 'Using "$1" ×$2: click your own pixel to apply (Esc to cancel)'],
    [/^已选中「(.+?)」：点击你自己的像素使用（Esc 取消）$/, 'Selected "$1": click your own pixel to use it (Esc to cancel)'],
    [/^「(.+?)」已经用完了，可在商店继续购买$/, '"$1" is used up — buy more in the Shop'],
    [/^「(.+?)」已用完，可在商店继续购买（Esc 取消）$/, '"$1" is used up — buy more in the Shop (Esc to cancel)'],
    [/^线画笔：尚未购买，前往商店（200 积分）$/, 'Line brush: not owned — go to Shop (200 pts)'],
    [/^面画笔：尚未购买，前往商店（400 积分）$/, 'Rect brush: not owned — go to Shop (400 pts)'],
    [/^查看规则$/, 'View rules'],
    [/^(\d+) 分钟后失效$/, 'expires in $1 min'],
    [/^剩 (\d+) 分$/, '$1 min left'],
    [/^剩 ([\d,]+) 次$/, '$1 hits left'],
    [/^屏障 ×(\d+) · 剩 (\d+) 分$/, 'Barrier ×$1 · $2 min left'],
    [/^护盾 ×(\d+)$/, 'Shields ×$1'],
    [/^(.+?) 剩 ([\d,]+) 次 · (\d+) 分$/, '$1 · $2 hits left · $3 min'],
    [/^区域保护 剩 (\d+) 次$/, 'Area protection · $1 hits left'],
    [/^全体保护$/, 'Global protection'],
    [/^区域保护$/, 'Area protection'],
    [/^已解锁$/, 'Unlocked'],
    [/^未购买$/, 'Not owned'],
    [/^已拥有$/, 'Owned'],
    [/^自定义$/, 'Custom'],

    // 帮助统计行
    [/^我的数据：(\d+) 个像素 · (\d+) 层护盾 · ([\d.]+) 积分$/, 'My stats: $1 pixels · $2 shield layers · $3 points'],
    [/^(.+?) · 我的数据：(\d+) 个像素 · (\d+) 层护盾 · ([\d.]+) 积分$/, '$1 · My stats: $2 pixels · $3 shield layers · $4 points'],
    [/^我的数据：(\d+) 个像素 · (\d+) 层护盾 · ([\d.]+) 积分 · 道具：(.+)$/, 'My stats: $1 pixels · $2 shield layers · $3 points · Items: $4'],

    // 杂项片段替换（兜底，保持可读）
    [/每日在线 (\d+) 分钟/g, 'Daily online $1 min'],
    [/每日探索 (\d+) 个新区域/g, 'Explore $1 new regions'],
    [/每日观察 (\d+) 个像素/g, 'Inspect $1 pixels'],
    [/每日调色 (\d+) 种颜色/g, 'Try $1 colors'],
    [/连续 (\d+) 天/g, '$1-day streak'],
  ];

  // ---------------- 兜底词组（处理遗漏的片段） ----------------
  var PHRASES = [
    ['使用后可保护「你当前拥有的全部像素」或「在画布上框选的矩形区域」', 'Protects "all pixels you currently own" or "a rectangle selected on the canvas" for'],
    ['小时，期间共抵挡 n 次攻击（护盾/屏障之后的新外层，优先消耗）。', ' hours, blocking n attacks (an outer layer after shields/barrier, used first).'],
    ['价格 = n × max(0.5, 1 − 0.5×√(n/676767))，购买前先填 n', 'Price = n × max(0.5, 1 − 0.5×√(n/676767)); enter n first'],
    ['不消耗积分', 'costs no points'],
    ['不需要消耗积分', 'costs no points'],
    ['不需要落笔', 'no painting needed'],
    ['积分不足', 'Not enough points'],
    ['积分', 'points'],
    ['像素', 'pixels'],
    ['护盾', 'shield'],
    ['屏障', 'barrier'],
    ['区域保护', 'area protection'],
    ['全体保护', 'global protection'],
    ['保护', 'protection'],
    ['已解锁', 'Unlocked'],
    ['已拥有', 'Owned'],
    ['未购买', 'Not owned'],
    ['已领取', 'Claimed'],
    ['已购买', 'Bought'],
    ['已绘制', 'Painted'],
    ['已擦除', 'Erased'],
    ['已使用', 'Used'],
    ['已选中', 'Selected'],
    ['已开启', 'Activated'],
    ['已跳转', 'Jumped'],
    ['已取消', 'Cancelled'],
    ['已满', 'Full'],
    ['正在', 'Now '],
    ['点击', 'Click '],
    ['格子', 'cells'],
    ['空格子', 'empty cells'],
    ['同色', 'same color'],
    ['跳过', 'Skipped'],
    ['上限', 'limit'],
    ['剩余', 'left'],
    ['分钟', ' min'],
    ['小时', ' h'],
    ['秒', ' s'],
    ['当前', 'current'],
    ['拥有', 'own'],
    ['全部', 'all'],
    ['这个', 'this'],
    ['这些', 'these'],
    ['自己', 'your own'],
    ['别人', 'others'],
    ['商店', 'Shop'],
    ['任务', 'Tasks'],
    ['玩法', 'How to play'],
    ['登录', 'Log in'],
    ['注册', 'Sign up'],
    ['昵称', 'nickname'],
    ['密码', 'password'],
    ['账号', 'account'],
    ['永久', 'permanent'],
    ['活动', 'event'],
    ['名称', 'name'],
    ['颜色', 'color'],
    ['纯色', 'pure color'],
    ['淡色', 'light color'],
    ['护盾层', 'shield layers'],
    ['次', ' times'],
    ['格', ' cells'],
    ['层', ' layers'],
    ['个', ''],
    ['张', ' cards'],
    ['点', ' pts'],
    ['秒', ' s'],
    ['分', ' min'],
    ['天', ' days'],
    ['块', ' chunks'],
  ].sort(function (a, b) { return b[0].length - a[0].length; });

  function cleanup(s) {
    return s
      .replace(/：/g, ': ')
      .replace(/，/g, ', ')
      .replace(/。/g, '.')
      .replace(/；/g, '; ')
      .replace(/！/g, '!')
      .replace(/？/g, '?')
      .replace(/（/g, ' (')
      .replace(/）/g, ')')
      .replace(/「/g, '"')
      .replace(/」/g, '"')
      .replace(/、/g, ', ')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/\s+([.,;:!?])/g, '$1');
  }

  function phraseReplace(s) {
    var out = s;
    for (var i = 0; i < PHRASES.length; i++) {
      var pair = PHRASES[i];
      if (out.indexOf(pair[0]) !== -1) {
        out = out.split(pair[0]).join(pair[1]);
        if (!/[\u4e00-\u9fff]/.test(out)) break;
      }
    }
    return out;
  }

  function t(raw) {
    if (raw === null || raw === undefined) return raw;
    var s = String(raw);
    if (lang !== 'en') return s;
    if (!/[\u4e00-\u9fff]/.test(s)) return s;
    var trimmed = s.trim();
    var lead = s.slice(0, s.indexOf(trimmed));
    var trail = s.slice(lead.length + trimmed.length);
    if (Object.prototype.hasOwnProperty.call(EXACT, trimmed)) return lead + EXACT[trimmed] + trail;
    var out = s;
    for (var pi = 0; pi < PRE.length; pi++) {
      if (out.indexOf(PRE[pi][0]) !== -1) out = out.split(PRE[pi][0]).join(PRE[pi][1]);
    }
    for (var i = 0; i < RULES.length; i++) {
      var rule = RULES[i];
      if (rule[0].test(out)) {
        out = out.replace(rule[0], rule[1]);
        if (!/[\u4e00-\u9fff]/.test(out)) break;
      }
    }
    if (/[\u4e00-\u9fff]/.test(out)) out = partialReplace(out);
    if (/[\u4e00-\u9fff]/.test(out)) out = phraseReplace(out);
    return cleanup(out);
  }

  // 拼接类消息（如「已擦除 6 格 · +0.30 积分 · 2 格受保护跳过」）的片段替换
  var PARTIAL = [
    [/1 小时内防护 ([\d,]+) 次攻击/g, 'Blocks $1 attacks within 1 hour'],
    [/防护 ([\d,]+) 次攻击/g, 'Blocks $1 attacks'],
    [/当前积分 ([\d.]+) · 道具使用不消耗积分/g, 'Points: $1 · using items costs no points'],
    [/当前积分 ([\d.]+)/g, 'Points: $1'],
    [/可用积分 ([\d.]+)/g, 'Available points: $1'],
    [/当前生效的后端地址：/g, 'Current backend address: '],
    [/同源（留空）/g, 'Same origin (empty)'],
    [/永久解锁/g, 'Permanent unlock'],
    [/仅能购买一次/g, 'One-time purchase only'],
    [/可叠加购买/g, 'Stackable'],
    [/购买 ·/g, 'Buy ·'],
    [/新手保护卡/g, 'Newbie protection card'],
    [/新手活动/g, 'Newbie event'],
    [/永久保护/g, 'permanent protection'],
    [/区域保护/g, 'area protection'],
    [/全体保护/g, 'global protection'],
    [/厚护盾/g, 'Thick shield'],
    [/线画笔/g, 'Line brush'],
    [/面画笔/g, 'Rect brush'],
    [/线擦除/g, 'Line erase'],
    [/面擦除/g, 'Rect erase'],
    [/初来乍到/g, 'First Steps'],
    [/签到达人/g, 'Check-in Master'],
    [/三日之约/g, 'Three-Day Pact'],
    [/一周全勤/g, 'Perfect Week'],
    [/月度铁人/g, 'Iron Month'],
    [/驻足片刻/g, 'A Moment Here'],
    [/沉浸其中/g, 'Immersed'],
    [/画布常客/g, 'Canvas Regular'],
    [/初探边界/g, 'First Frontier'],
    [/像素探险家/g, 'Pixel Explorer'],
    [/色彩收集者/g, 'Color Collector'],
    [/全色调色盘/g, 'Full Palette'],
    [/收获满满/g, 'Bumper Harvest'],
    [/奖励猎人/g, 'Reward Hunter'],
    [/漫游者/g, 'Wanderer'],
    [/每日签到/g, 'Daily check-in'],
    [/成就任务/g, 'Achievements'],
    [/每日任务/g, 'Daily tasks'],
    [/已擦除 ([\d,]+) 格/g, 'Erased $1 cells'],
    [/已画线：([\d,]+) 格/g, 'Line drawn: $1 cells'],
    [/已画矩形：([\d,]+) 格/g, 'Rectangle drawn: $1 cells'],
    [/已领取「([^」]+)」/g, 'Claimed "$1"'],
    [/已购买「([^」]+)」/g, 'Bought "$1"'],
    [/已开启「?([^」：]+?)」?：/g, '$1 activated: '],
    [/已选中「([^」]+)」/g, 'Selected "$1"'],
    [/正在使用「([^」]+)」/g, 'Using "$1"'],
    [/跳过 ([\d,]+) 格同色/g, 'skipped $1 same-color cells'],
    [/([\d,]+) 格受保护跳过/g, '$1 protected cells skipped'],
    [/([\d,]+) 格被护盾\/屏障\/保护挡下/g, '$1 cells blocked by shields\/barriers\/protection'],
    [/([\d,]+) 格永久保护（跳过）/g, '$1 permanently protected (skipped)'],
    [/([\d,]+) 格会被护盾\/屏障\/保护挡下/g, '$1 cells blocked by shields\/barriers\/protection'],
    [/（跳过 ([\d,]+) 格同色）/g, '(skipped $1 same-color)'],
    [/（-([\d.]+) 积分）/g, ' (-$1 pts)'],
    [/\+([\d.]+) 积分/g, '+$1 pts'],
    [/积分已达上限/g, 'Points at cap'],
    [/已擦除 ([\d,]+) 格/g, 'Erased $1 cells'],
    [/消耗 ([\d.]+) 积分/g, 'costs $1 points'],
    [/再次点击绘制/g, 'click again to paint'],
    [/再次点击执行/g, 'click again to apply'],
    [/再次点击确认/g, 'click again to confirm'],
    [/大范围预览：/g, 'Large preview: '],
    [/预览：/g, 'Preview: '],
    [/点击画布选择起点/g, 'click the canvas to set the start'],
    [/把鼠标移到终点位置预览/g, 'move the mouse to preview the end point'],
    [/把鼠标移到对角点预览保护框/g, 'move the mouse to preview the protection box'],
    [/点击第一个对角点/g, 'click the first corner'],
    [/点击两个对角点/g, 'click two opposite corners'],
    [/框选保护区域/g, 'Select protection area'],
    [/保护选区/g, 'Protection area'],
    [/按次数继续生效/g, 'keeps working by remaining hits'],
    [/未扣积分/g, 'no points charged'],
    [/不扣分/g, 'no points charged'],
    [/不消耗积分/g, 'costs no points'],
    [/扣除/g, 'deduct'],
    [/扣除你/g, 'deducts from you'],
    [/受保护/g, 'protected'],
    [/保护/g, 'protection'],
    [/护盾/g, 'shield'],
    [/屏障/g, 'barrier'],
    [/积分/g, 'points'],
    [/像素/g, 'pixels'],
    [/格/g, ' cells'],
    [/次/g, ' hits'],
    [/层/g, ' layers'],
    [/张/g, ' cards'],
  ];

  function partialReplace(s) {
    var out = s;
    for (var i = 0; i < PARTIAL.length; i++) {
      var p = PARTIAL[i];
      if (p[0].test(out)) out = out.replace(p[0], p[1]);
      if (!/[\u4e00-\u9fff]/.test(out)) break;
    }
    return out;
  }

  // ---------------- DOM 自动翻译层 ----------------
  var textOrig = new WeakMap();
  var attrOrig = new WeakMap();
  var ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];
  var applying = false;

  function translateNode(node) {
    if (!node || node.nodeType !== 3) return;
    var parent = node.parentNode;
    if (parent && (parent.nodeName === 'SCRIPT' || parent.nodeName === 'STYLE')) return;
    var cur = node.nodeValue;
    var orig = textOrig.get(node);
    if (orig === undefined) {
      if (!/[\u4e00-\u9fff]/.test(cur || '')) return;
      orig = cur;
      textOrig.set(node, orig);
    }
    if (lang !== 'en') {
      if (cur !== orig) {
        applying = true;
        node.nodeValue = orig;
        applying = false;
      }
      return;
    }
    var next = t(orig);
    if (next !== cur) {
      applying = true;
      node.nodeValue = next;
      applying = false;
    }
  }

  function translateAttrs(el) {
    if (!el || el.nodeType !== 1) return;
    var rec = attrOrig.get(el);
    for (var i = 0; i < ATTRS.length; i++) {
      var name = ATTRS[i];
      if (!el.hasAttribute(name)) continue;
      if (!rec) {
        rec = {};
        attrOrig.set(el, rec);
      }
      var cur = el.getAttribute(name);
      if (rec[name] === undefined) {
        if (!/[\u4e00-\u9fff]/.test(cur || '')) continue;
        rec[name] = cur;
      }
      var next = lang === 'en' ? t(rec[name]) : rec[name];
      if (next !== cur) {
        applying = true;
        el.setAttribute(name, next);
        applying = false;
      }
    }
  }

  function processTree(root) {
    if (!root) return;
    if (root.nodeType === 3) {
      translateNode(root);
      return;
    }
    if (root.nodeType === 1) translateAttrs(root);
    if (!root.querySelectorAll) return;
    var nodes = root.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) translateAttrs(nodes[i]);
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var list = [];
    var n;
    while ((n = walker.nextNode())) list.push(n);
    for (var j = 0; j < list.length; j++) translateNode(list[j]);
  }

  var observer = null;
  var started = false;
  function startObserver() {
    if (started) return;
    started = true;
    processTree(document.documentElement);
    try {
      observer = new MutationObserver(function (mutations) {
        if (applying) return;
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          if (m.type === 'childList') {
            for (var a = 0; a < m.addedNodes.length; a++) processTree(m.addedNodes[a]);
          } else if (m.type === 'characterData') {
            // 应用代码重新赋值：把变化后的中文当作新的原文
            var node = m.target;
            var cur = node.nodeValue;
            if (lang === 'en' && /[\u4e00-\u9fff]/.test(cur || '')) {
              textOrig.set(node, cur);
              var next = t(cur);
              if (next !== cur) {
                applying = true;
                node.nodeValue = next;
                applying = false;
              }
            } else if (lang === 'zh') {
              textOrig.set(node, cur);
            }
          } else if (m.type === 'attributes') {
            var el = m.target;
            var name = m.attributeName;
            if (ATTRS.indexOf(name) === -1) continue;
            var val = el.getAttribute(name) || '';
            var rec = attrOrig.get(el) || {};
            attrOrig.set(el, rec);
            if (lang === 'en' && /[\u4e00-\u9fff]/.test(val)) {
              rec[name] = val;
              var tv = t(val);
              if (tv !== val) {
                applying = true;
                el.setAttribute(name, tv);
                applying = false;
              }
            } else {
              rec[name] = val;
            }
          }
        }
      });
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ATTRS,
      });
    } catch (e) {
      /* ignore */
    }
  }

  var listeners = [];
  function applyLang(next) {
    lang = next === 'en' ? 'en' : 'zh';
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch (e) {
      /* ignore */
    }
    document.documentElement.setAttribute('lang', lang === 'en' ? 'en' : 'zh-CN');
    var titleEl = document.querySelector('title');
    if (titleEl) {
      if (titleEl.__pwZh === undefined) titleEl.__pwZh = titleEl.textContent;
      titleEl.textContent = lang === 'en' ? t(titleEl.__pwZh) : titleEl.__pwZh;
    }
    applying = true;
    processTree(document.documentElement);
    applying = false;
    updateLangButtons();
    for (var i = 0; i < listeners.length; i++) {
      try {
        listeners[i](lang);
      } catch (e) {
        /* ignore */
      }
    }
    updateLangButtons();
  }

  function updateLangButtons() {
    var btns = document.querySelectorAll('.lang-btn');
    for (var i = 0; i < btns.length; i++) {
      btns[i].textContent = lang === 'en' ? '中文' : 'EN';
      btns[i].title = lang === 'en' ? '切换为中文 / Switch to Chinese' : 'Switch to English / 切换到英文';
      btns[i].setAttribute('aria-label', btns[i].title);
    }
  }

  function makeLangButton() {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-ghost lang-btn';
    b.id = 'langBtn';
    b.addEventListener('click', function () {
      applyLang(lang === 'en' ? 'zh' : 'en');
    });
    return b;
  }

  window.PW_I18N = {
    get lang() {
      return lang;
    },
    t: t,
    setLang: applyLang,
    onChange: function (fn) {
      if (typeof fn === 'function') listeners.push(fn);
    },
    langButton: makeLangButton,
    refresh: function () {
      updateLangButtons();
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      startObserver();
      applyLangEarlyTitle();
    });
  } else {
    startObserver();
    applyLangEarlyTitle();
  }

  function applyLangEarlyTitle() {
    document.documentElement.setAttribute('lang', lang === 'en' ? 'en' : 'zh-CN');
    var titleEl = document.querySelector('title');
    if (titleEl) {
      titleEl.__pwZh = titleEl.textContent;
      if (lang === 'en') titleEl.textContent = t(titleEl.__pwZh);
    }
    if (lang === 'en') {
      applying = true;
      processTree(document.body);
      applying = false;
    }
  }
})();
