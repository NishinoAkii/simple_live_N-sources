/*
 * 快手直播（live.kuaishou.com）—— SimpleLive 直播源脚本，接口见 doc/live_source_api.md（v1）
 *
 * 房间号 = 主播的 principalId（快手号，https://live.kuaishou.com/u/<id>）；也接受 3x… 形式的
 * 用户 id（网页会换成快手号，详情里的 roomId 以快手号为准）。登录是可选的（见“登录”）。
 *
 * 接口（列表、搜索、房间页 2026-10 从日本 / 台湾 / 新加坡 / 香港出口实测，均未见地区限制）：
 * - 推荐：/live_api/hot/list?type=HOT&filterType=0&page=&pageSize=24（游客可用，一页约 50 个）。
 * - 分类：/live_api/category/data?type=<2..8>&page=&size=（大类 2 PC端游 / 3 主机 / 4 手游 /
 *   5 棋牌 / 6 娱乐 / 7 综合 / 8 文化，一页 50 个小类）；结果在 Storage 里缓存一天，取不到时用旧的。
 *   游戏小类的直播间：/live_api/gameboard/list?gameId=&page=&pageSize=20&filterType=0；
 *   娱乐 / 综合 / 文化（小类 id 为 100000x）：/live_api/non-gameboard/list，按 cursor 翻页。
 * - 搜索主播：/live_api/search/author（游客可用，但结果很少，很多关键词返回空列表；空时退回
 *   /live_api/search/overview 的 authors）。搜索直播间：/live_api/search/liveStream 对游客返回
 *   result=10「服务器繁忙」，退回综合搜索 overview：其中的 liveStreams（游客也是空的）+ 正在直播
 *   的主播 + 第一个同名分类（如“和平精英”）下的热门直播间（翻页沿用分类的翻页）。
 *   登录后这些请求带账号的 Cookie（没有用真实账号验证过登录后结果是否更多）。
 * - 房间：网页 /u/<id> 的 window.__INITIAL_STATE__.liveroom.playList[0]（服务端渲染，游客可用）。
 *   里面有 FLV（playUrls.h264 / hevc 的 adaptationSet.representation，高清 / 超清 / 蓝光 4M /
 *   蓝光 8M / 4K，CDN 每次不同：tx / hw / ws-origin.pull.yximgs.com，带 txSecret / hwSecret 等，约 24 小时
 *   有效）和一条 HLS（hlsPlayUrl，只有房间最低的一档，高清或超清，带 auth_key / wsSecret；改清晰度
 *   或改扩展名都会 403）。FLV 文件名带档位：_Game{Avc|Hevc}{Fhd|Hd|Sd}L<n>[Lto|Abenc…].flv，
 *   同名同 level 的 H.264 和 H.265 档位不一定同档（蓝光 4M 可能是 AvcFhdL0 + HevcHdL1）。播放不需要请求头（给了 referer，CDN 不检查）。网页里没有直播标题和单个直播间
 *   的在线人数：标题优先用列表 / 搜索里见过的，人数同理（gameInfo.watchingCount 是整个分类的）。
 *   未开播：isLiving=false、status.forbiddenState=671；快手号不存在：errorType.type=22。
 *   room() 取房间页的请求标 play: true（清晰度和播放地址都来自这一页）：“播放时使用登录账号”关着时
 *   App 按游客发。带登录取到的页面说在播却没有播放地址时，按游客（guest: true，App.features 含 "playLogin" 时）再取一次，用那一页的地址。
 * - 弹幕（两条路）：
 *   · 没登录：轮询手机网页的接口 livev.m.chenzhongtech.com/wap/live/feed?liveStreamId=（之后加 &cursor=），
 *     请求头为手机版 Chrome 的 UA、Accept、Referer。请求失败（网络错误、非 2xx、不是 JSON）时同一路径换
 *     另一个主机 m.gifshow.com 再试一次（之后先用答复了的那个主机）；result 不是 1 算拒绝，不换主机。
 *     返回的 JSON 可能被再包成 JSON 字符串
 *     （最多三层），有 data 时取 data。cursor 为空时沿用上一个；等 pullCycleSeconds（限 1～10 秒，
 *     默认 3）后发下一次，同时只有一个请求。第一次最多试 3 次（间隔 0.6、1.4 秒），第一次拿到结果即就绪；
 *     之后连续失败按 1、2、4、8、8… 秒退避，连续第 9 次失败时报告断开（App 退避后重新开始）。
 *     liveStreamFeeds 只转发 type 为 comment 的（其他类型忽略），按 id 去重（没有 id 时按用户 + 时间 + 内容；
 *     最后一次轮询后 30 分钟内重连也沿用），currentWatchingCount（“5.6w”“1.2万”）作为在线人数。
 *     做法来自 PureLive / pure_live，没有连上真实接口验证过。
 *   · 登录后：wss + protobuf（下面的协议）。token 和地址先从带登录取到的房间页 __INITIAL_STATE__.liveroom
 *     里找（token；websocketUrls / webSocketAddresses / 嵌套的 websocketInfo，键名不分大小写）；房间页是按游客
 *     取的（开关关着）时带登录再取一次房间页。还没有时请求 /live_api/liveroom/websocketinfo?liveStreamId=
 *     （带登录 Cookie，Referer 为 /u/<id>，请求头 Kww = decodeURIComponent(kwfv1) + "###ssrc"；kwfv1 取 Cookie 里的，
 *     没有时取设置项里用户粘贴的值）。拿不到 token、连不上、10 秒内没有进房确认或服务器报错（103）时放弃
 *     WebSocket，改用上面的轮询；进房确认后 30 秒内就断开的也算放弃（App 重连时改用轮询）。放弃后 10 分钟内
 *     这场直播直接轮询。游客不请求 websocketinfo（快手要求网页签名，
 *     游客直接请求一律返回 result=2）。
 *   · 协议：SocketMessage（payloadType 200 进房 CSWebEnterRoom{1 token, 2 liveStreamId, 7 pageId}，不写值为 0 的
 *     3、4 两个字段（参考分支说服务器拒绝带它们的进房包）；1 心跳，20 秒一次；300 进房确认；310 SCWebFeedPush：
 *     commentFeeds 弹幕、displayWatchingCount 人数、systemNoticeFeeds 系统提示；103 错误，601 = 直播结束）；
 *     compressionType 2 为 gzip，3 为 AES-128-CBC（网页内置密钥）。协议按网页 app.js 内置的 proto 定义实现；
 *     解包用合成数据在 QuickJS 运行时里验证过，没有连上过真实弹幕服务器。
 *   · 表情：弹幕里的 [名字] 显示为图片（App.features 含 "emotes" 时）。表情表优先取房间页
 *     pcConfig.pcConfig.config["pcLive.webConfig.emojiPanel"]，没有时请求 /live_api/emoji/panel
 *     （data 为 {"[名字]": 地址}），在 Storage 里缓存一天。
 * - 登录（可选，App.features 含 "login" 的 App）：在 App 里打开 live.kuaishou.com 网页登录，罐里有
 *   kuaishou.live.web_st / kuaishou.server.web_st / kuaishou.live.web_at / passToken 之一即算登录。
 *   用途：WebSocket 弹幕；推荐、分类、搜索、直播间页面（包括关注列表刷新）等发往 live.kuaishou.com 的请求
 *   都带账号的 Cookie（“播放时使用登录账号”关着时，取直播间页面的请求按游客发）。账号自己的 Cookie
 *   （包括其中的 did）脚本不改写、不轮换。kwfv1 网页存在 localStorage 里，App 的登录可能取不到，
 *   所以另有设置项让用户粘贴（设置项只在新版 App 里显示）。没有用真实账号测试过。
 * - 请求节奏：发往 live.kuaishou.com 的房间页和接口请求排队，最多 3 个同时进行，两次开始之间至少隔
 *   300 毫秒再加 0～150 毫秒随机。打开直播间、搜索、列表、弹幕的请求排在关注列表刷新的开播状态查询
 *   （liveStatus）前面。App 每次调用限 20 秒，所以：一次调用里的请求都在 18 秒内发完（每个请求的超时也不超过
 *   剩下的时间）；排队 12 秒还没开始、或者调用剩下不到 2 秒的请求不再发，报“请求较多”（调用失败以后它的请求
 *   不会再发出去）；最多排 30 个，排满时后台的开播状态查询先报“请求较多”。分类 13 秒后不再开始新的一页。
 * - 冷却：限流（result 2 / 15、HTTP 429、文字“请求过快 / 访问太快 / 请求频繁”）后，同一类请求（房间页 / 列表 /
 *   搜索 / 弹幕凭证 / 表情）冷却 5 分钟；房间页被风控（换会话后仍然要求验证）时全部房间页冷却 5 分钟，提示
 *   要求验证；某个直播间的页面读不出来时只有这个直播间冷却。冷却记在 Storage 里（重启后也算；存下的截止时间
 *   比现在晚 5 分钟以上时改为现在加 5 分钟，设备时钟曾经调快时不会一直挡着）。冷却中、请求较多时不发，有之前的结果就用（10 分钟内的同一房间页、本次运行里同一个列表 / 搜索
 *   请求、分类缓存），没有就报错。分类没取全时只缓存 10 分钟。错误都变成中文提示，不循环重试（只在网络错误、
 *   时间还够时隔 1 秒重试一次：代理换出口时偶尔会 TLS 重置）。
 * - 匿名会话（没登录时用本源 Cookie 罐里的游客 Cookie）：
 *   · did：快手首次响应下发（Set-Cookie），脚本存进 Storage，Cookie 丢了就写回；没有下发就按网页格式
 *     （web_ + 32 位十六进制）生成并固定。
 *   · 浏览器标识：每个匿名会话随机选一个桌面浏览器（Chrome / Edge，Windows / macOS，主版本 136～141），
 *     UA 和对应的 sec-ch-ua / sec-ch-ua-mobile / sec-ch-ua-platform 请求头一起用，存在 Storage 里；
 *     登录后也用它，但不轮换。
 *   · 轮换：房间页返回风控（验证码页、HTTP 401 / 403、errorType 400002 / 10 / 16）或读不出来时，丢掉这个
 *     匿名会话（did 等设备 Cookie、Storage 里的 did 和浏览器标识），换一个新的（另一个浏览器标识），同一请求
 *     再发一次；还不行就进入上面的冷却。脚本接口没有删除 Cookie 的办法：原来有值的设备 Cookie（did、didv、
 *     clientid、client_key、kpn、kuaishou.live.bfb1s）在 live.kuaishou.com 上改写为空值，kuaishou.com 上的
 *     改写为只属于 kuaishou.com 的空值（不再发往 live.kuaishou.com）；换会话后发出的请求一有响应就修补，不留空值：
 *     快手重新下发了的，用新值补上空的那一份（快手的 Cookie 在 kuaishou.com 上时两份同值）；没有重新下发的，
 *     did 用脚本生成的新值（web_ + 32 位十六进制），其他的恢复原来的值。轮换前再读一次登录状态，登录着时不轮换：
 *     带登录的房间页被风控时按游客（guest: true，同上）再请求一次，还不行就冷却。
 *   · 设备上报：room() 成功后（App 打开直播间时调用；关注列表刷新时在播的直播间也会调用 room()，
 *     脚本分不出这两种），向 log-sdk.ksapisrv.com/rest/wd/common/log/collect/misc2
 *     ?v=3.9.49&kpn=KS_GAME_LIVE_PC POST 一条网页日志 SDK 格式的记录（identity_package.device_id = did Cookie，
 *     product_name KS_GAME_LIVE_PC，一个 GAME_DETAL_PAGE 页面事件，设备信息取当前的浏览器标识）。
 *     每个 did 最多一次，失败不重试；登录着时不发（发之前再读一次登录状态）。冷却中、请求较多时沿用旧页面的
 *     room() 不发。参考 App（PureLive、xuanxuan 分支）这样为匿名设备
 *     “注册”；它对风控有没有作用没有验证过。
 * - 脚本不计算网页的 __NS_hxfalcon 签名，不解验证码。
 * - 链接：live.kuaishou.com/u/<id>、/profile/<id>，(livev|v).m.chenzhongtech.com/fw/live/<id>，
 *   m.gifshow.com/fw/live/<id>；v.kuaishou.com/<短码> 整段作为房间号传进 room()，由脚本跟随
 *   302 换成快手号（App 收藏 / 历史请以 room() 返回的 roomId 为准；手头没有真实短链，只验证了
 *   无效短码的报错）。
 * - 接口的 data.result：1 成功，2 请求过快，10 服务器繁忙，400002 需要验证码，67606 地区不支持，
 *   60200 需要登录；都会变成中文错误提示。
 * - 没有醒目留言；礼物、点赞、分享不转发。
 */

const KS_ORIGIN = "https://live.kuaishou.com"
// 轮换匿名会话时改写 kuaishou.com 上的设备 Cookie 用
const KS_COOKIE_PARENT = "https://kuaishou.com/"
// 手机网页的弹幕接口：先用上一次答复的那个，失败时换另一个再试一次
const KS_FEED_HOSTS = ["https://livev.m.chenzhongtech.com", "https://m.gifshow.com"]
const KS_FEED_REFERER = "https://livev.m.chenzhongtech.com/"
const KS_FEED_UA = "Mozilla/5.0 (Linux; Android 16; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0 Mobile Safari/537.36"
// 网页日志 SDK 的设备上报
const KS_LOG_URL = "https://log-sdk.ksapisrv.com/rest/wd/common/log/collect/misc2?v=3.9.49&kpn=KS_GAME_LIVE_PC"
const KS_UA_MOBILE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"
const KS_ID = /^[A-Za-z0-9_\-]{2,64}$/
const KS_SHORT = /^(?:https?:\/\/)?v\.kuaishou\.com\/([A-Za-z0-9]+)/

// 登录后出现的 Cookie（和 login.cookieNames 一致）
const KS_LOGIN_COOKIES = ["kuaishou.live.web_st", "kuaishou.server.web_st", "kuaishou.live.web_at", "passToken"]
// 匿名会话的设备 Cookie
const KS_DEVICE_COOKIES = ["did", "didv", "clientid", "client_key", "kpn", "kuaishou.live.bfb1s"]

// 时间（毫秒）。second 是弹幕轮询里的“1 秒”（pullCycleSeconds、退避都按它算）；测试用 timingForTest 改小
const KS_T = {
  gap: 300,                 // 发往 live.kuaishou.com 的请求：两次开始之间至少隔多久
  jitter: 150,              // 再加 0～jitter 的随机
  inflight: 3,              // 最多同时进行几个
  queueWait: 12000,         // 排队超过这么久还没开始的不再发，报“请求较多”
  queueMax: 30,             // 最多排多少个（排满时后台的开播状态查询先让位）
  callBudget: 18000,        // 一次调用里的请求都在这么久之内发完（App 限 20 秒）
  minLeft: 2000,            // 剩下的时间不到这么多时不再开始新的请求
  categoryWait: 13000,      // 分类：这么久以后不再开始新的一页
  cooldown: 5 * 60 * 1000,  // 限流、风控后同一类请求的冷却（读到的剩余时间也不超过它）
  pageCache: 10 * 60 * 1000,// 冷却中可以沿用多久以内的房间页
  partialCache: 10 * 60 * 1000, // 没取全的分类缓存多久
  second: 1000,
  feedTimeout: 8000,
  wsTimeout: 8000,
  ackTimeout: 10000,        // 发出进房包后等进房确认
  heartbeat: 20000,         // WebSocket 心跳间隔
  wsShortLived: 30000,      // 进房确认后这么短时间内断开也算 WebSocket 不可用
  wsGiveUp: 10 * 60 * 1000, // WebSocket 放弃后，这场直播多久内直接轮询
  seenTtl: 30 * 60 * 1000,  // 弹幕轮询的去重记录：最后一次轮询后保留多久
  netRetry: 1000,           // 网络错误后隔多久重试一次
}
const KS_DAY = 24 * 3600 * 1000
// 弹幕轮询：第一次请求的重试间隔（秒）；连续失败多少次以内退避重试
const KS_FEED_FIRST_RETRY = [0.6, 1.4]
const KS_FEED_MAX_FAILURES = 8

// 分类大类（/live_api/category/config，2026-10）；6/7/8 的小类走 non-gameboard
const KS_TYPES = [
  ["2", "PC端游"], ["3", "主机游戏"], ["4", "手游直播"], ["5", "棋牌直播"],
  ["6", "娱乐天地"], ["7", "综合直播"], ["8", "科技文化"],
]
const KS_NON_GAME = ["6", "7", "8"]

const KS_RESULT = {
  2: "请求过快，快手暂时拒绝了请求，请稍后再试",
  10: "快手服务器繁忙，请稍后再试",
  15: "请求过于频繁，请稍后再试",
  16: "请求被快手拒绝，请稍后再试",
  22: "找不到这个快手号的直播间",
  109: "需要登录快手账号",
  60200: "需要登录快手账号",
  67601: "这是私密直播间",
  67606: "该直播当前地区暂不支持观看",
  400002: "快手要求完成验证码，请稍后再试（或先在浏览器里打开一次 live.kuaishou.com）",
  671: "主播当前未开播",
  999: "找不到这个主播",
}
// 房间页 errorType：限流的进入冷却，风控的轮换匿名会话
const KS_LIMIT_TYPES = [2, 15]
const KS_RISK_TYPES = [400002, 10, 16]

// 弹幕包 compressionType=3 的 AES-128-CBC 密钥（网页 app.js 内置）
const KS_AES_KEY = "PPbzKKL7NB15leYy"
const KS_AES_IV = "JRODKJiolJ9xqso0"

// 桌面浏览器标识：每个匿名会话随机选一个
const KS_BROWSER_VERSIONS = [136, 137, 138, 139, 140, 141]

// ---- 进程内的弹幕状态（引擎空闲 3 分钟后关闭，随之清空） ----
const ksFeedSeen = new Map()   // liveStreamId → { keys: Map, at }：轮询发过的弹幕（重连后沿用）
const ksWsGaveUp = new Map()   // liveStreamId → 放弃 WebSocket 的时间
let ksFeedHost = 0             // 弹幕轮询先用哪个主机：上一次答复的那个

function ksCount(v) {
  if (typeof v === "number") return Math.round(v)
  const s = String(v ?? "").trim().toLowerCase()
  const n = parseFloat(s.replace(/,/g, ""))
  if (!isFinite(n)) return 0
  if (s.includes("亿")) return Math.round(n * 1e8)
  if (s.includes("万") || s.includes("w")) return Math.round(n * 10000)
  if (s.includes("k")) return Math.round(n * 1000)
  return Math.round(n)
}

function ksStr(v) {
  return v === undefined || v === null ? "" : String(v).trim()
}

function ksInt(v) {
  if (typeof v === "number") return isFinite(v) ? Math.trunc(v) : null
  const s = ksStr(v)
  if (!/^-?\d+$/.test(s)) return null
  return parseInt(s, 10)
}

function ksSleep(ms) {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)))
}

function ksErr(e) {
  return String(e && e.message ? e.message : e)
}

/** App 是否支持接口 v1 之后加的功能；旧版 App 没有 App.features */
function ksFeature(name) {
  try {
    return typeof App !== "undefined" && Array.isArray(App.features) && App.features.includes(name)
  } catch (e) {
    return false
  }
}

/** “播放时使用登录账号”关着（旧版 App 没有这一项，当作开着） */
function ksPlayLoginOff() {
  try {
    return typeof App !== "undefined" && App.playLogin === false
  } catch (e) {
    return false
  }
}

/** 设置项的值（旧版 App 没有 Settings） */
function ksSetting(key) {
  try {
    return typeof Settings !== "undefined" ? Settings.get(key) : null
  } catch (e) {
    return null
  }
}

/** Cookie 头里第一个值不为空的 name（轮换后可能有空值的同名 Cookie） */
function ksCookieValue(cookies, name) {
  if (!cookies) return ""
  if (typeof cookies === "object") return ksStr(cookies[name])
  for (const part of String(cookies).split(";")) {
    const i = part.indexOf("=")
    if (i > 0 && part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim()
      if (v) return v
    }
  }
  return ""
}

function ksLoggedInBy(cookies) {
  return KS_LOGIN_COOKIES.some((n) => !!ksCookieValue(cookies, n))
}

function ksResultError(result, msg) {
  const known = KS_RESULT[result]
  return new Error(known ? `快手：${known}` : `快手接口返回错误 ${result}${msg ? "：" + msg : ""}`)
}

function ksRateLimitText(text) {
  return /请求过快|访问太快|请求频繁|访问过于频繁|请求过于频繁|操作太快/.test(String(text || ""))
}

/** 接口的 result / 错误文字是不是限流 */
function ksIsRateLimit(result, msg) {
  const r = ksInt(result)
  return r === 2 || r === 15 || ksRateLimitText(msg)
}

/** 冷却中的提示 */
function ksLimitError(left, why) {
  const m = Math.max(1, Math.ceil(left / 60000))
  const text = why === "risk"
    ? `快手要求验证（风控），约 ${m} 分钟内暂停打开直播间页面，请稍后再试（或先在浏览器里打开一次 live.kuaishou.com）`
    : why === "unreadable"
      ? `这个快手直播间页面读不出来（网页结构可能变了），约 ${m} 分钟后再试`
      : `快手：请求过快，约 ${m} 分钟内暂停这类请求，请稍后再试`
  const e = new Error(text)
  e.ksLimited = true
  return e
}

/** 排队太久、排满或剩下的时间不够时：这个请求没有发出 */
function ksBusyError() {
  const e = new Error("快手：请求较多，这次请求没有发出，请稍后再试")
  e.ksBusy = true
  return e
}

/** 一次调用的期限：调用里的请求都在 callBudget 之内发完；low：后台的开播状态查询，排在别的请求后面 */
function ksCtx(low) {
  return { until: Date.now() + KS_T.callBudget, low: !!low }
}

/** Cookie 头里每个名字的全部值（同名的可能有几个） */
function ksCookieValues(cookies, name) {
  const out = []
  for (const part of String(cookies || "").split(";")) {
    const i = part.indexOf("=")
    if (i > 0 && part.slice(0, i).trim() === name) out.push(part.slice(i + 1).trim())
  }
  return out
}

/**
 * 换匿名会话后的修补：live.kuaishou.com 上还是空值的设备 Cookie，有快手新下发的值就用它，
 * 没有时 did 用新生成的，其他的恢复换会话前的值。返回要写回 live.kuaishou.com 的 "a=1; b=2"（不用写时为 ""）
 */
function ksRepairCookies(header, old, freshDid) {
  const out = []
  for (const name of Object.keys(old || {})) {
    const values = ksCookieValues(header, name)
    if (!values.includes("")) continue
    const value = values.find((v) => v) || (name === "did" ? freshDid : ksStr(old[name]))
    if (value) out.push(`${name}=${value}`)
  }
  return out.join("; ")
}

/** 接口路径 → 冷却的类别 */
function ksApiKind(path) {
  if (path.includes("/search/")) return "search"
  if (path.includes("/liveroom/websocketinfo")) return "wsinfo"
  if (path.includes("/emoji/")) return "emoji"
  return "list"
}

/** 图片地址：// 开头的补 https:，http 换成 https；不是网址时为 "" */
function ksHttps(v) {
  let s = ksStr(v)
  if (!s) return ""
  if (s.startsWith("//")) s = "https:" + s
  else if (s.startsWith("http://")) s = "https://" + s.slice(7)
  return /^https:\/\/[^\s\/?#]+/.test(s) ? s : ""
}

// ---------------- 浏览器标识 ----------------

/** { b: "chrome" | "edge", p: "win" | "mac", v: 主版本 } → UA 和对应的客户端提示请求头 */
function ksIdentity(saved) {
  const v = saved.v
  const mac = saved.p === "mac"
  const edge = saved.b === "edge"
  const os = mac ? "Macintosh; Intel Mac OS X 10_15_7" : "Windows NT 10.0; Win64; x64"
  const ua = `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36` +
    (edge ? ` Edg/${v}.0.0.0` : "")
  const brand = edge ? "Microsoft Edge" : "Google Chrome"
  return {
    key: `${saved.b}-${saved.p}-${v}`,
    saved: { b: saved.b, p: saved.p, v },
    ua,
    hints: {
      "sec-ch-ua": `"Chromium";v="${v}", "Not=A?Brand";v="24", "${brand}";v="${v}"`,
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": mac ? "\"macOS\"" : "\"Windows\"",
    },
    // 设备上报里的系统和机型
    os: mac ? "10_15_7" : "NT 10.0",
    model: mac ? "Macintosh" : "Windows",
  }
}

function ksValidIdentity(s) {
  return !!s && typeof s === "object" && (s.b === "chrome" || s.b === "edge") && (s.p === "win" || s.p === "mac") &&
    KS_BROWSER_VERSIONS.includes(s.v)
}

/** 随机选一个桌面浏览器标识（excludeKey：换会话时不选原来那个） */
function ksPickIdentity(excludeKey) {
  const all = []
  for (const b of ["chrome", "edge"]) {
    for (const p of ["win", "mac"]) {
      for (const v of KS_BROWSER_VERSIONS) all.push({ b, p, v })
    }
  }
  const pool = all.filter((x) => ksIdentity(x).key !== excludeKey)
  return ksIdentity(pool[Math.floor(Math.random() * pool.length)])
}

function ksHex(n) {
  let s = ""
  for (let i = 0; i < n; i++) s += "0123456789abcdef"[Math.floor(Math.random() * 16)]
  return s
}

function ksUuid() {
  return `${ksHex(8)}-${ksHex(4)}-4${ksHex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${ksHex(3)}-${ksHex(12)}`
}

/** 设备上报的内容（网页日志 SDK 3.9.49 的格式，和参考 App 一样） */
function ksDeviceReport(did, ident, game, now) {
  const session = ksUuid()
  return {
    common: {
      identity_package: { device_id: did, global_id: "" },
      app_package: { language: "zh-CN", platform: 10, container: "WEB", product_name: "KS_GAME_LIVE_PC" },
      device_package: { os_version: ident.os, model: ident.model, ua: ident.ua },
      need_encrypt: "false",
      network_package: { type: 3 },
      h5_extra_attr: JSON.stringify({
        sdk_name: "webLogger", sdk_version: "3.9.49", sdk_bundle: "log.common.js", app_version_name: "",
        host_product: "", resolution: "1920x1080", screen_with: 1920, screen_height: 1080,
        device_pixel_ratio: 1, domain: "https://live.kuaishou.com",
      }),
      global_attr: "{}",
    },
    logs: [{
      client_timestamp: now,
      client_increment_id: 1000 + Math.floor(Math.random() * 8999),
      session_id: session,
      time_zone: "GMT+08:00",
      event_package: {
        task_event: {
          type: 1,
          status: 0,
          operation_type: 1,
          operation_direction: 0,
          session_id: session,
          url_package: {
            page: "GAME_DETAL_PAGE",
            identity: ksUuid(),
            page_type: 2,
            params: JSON.stringify({ game_id: ksStr(game && game.id), game_name: ksStr(game && game.name) }),
          },
          element_package: {},
        },
      },
    }],
  }
}

// ---------------- 房间页 ----------------

// 把 __INITIAL_STATE__ 里的 JS 字面量（含 undefined）转成 JSON
function ksParseState(html) {
  const start = html.indexOf("window.__INITIAL_STATE__=")
  if (start < 0) return null
  let end = html.indexOf(";(function(){var s;", start)
  if (end < 0) end = html.indexOf("</script>", start)
  if (end < 0) return null
  const text = html.slice(start + "window.__INITIAL_STATE__=".length, end)
    .replace(/([:\[,])undefined(?=[,\}\]])/g, "$1null")
  try {
    return JSON.parse(text)
  } catch (e) {
    return null
  }
}

// playUrls 有两种形状：房间页 {h264:{adaptationSet}, hevc:{…}}，列表 [{adaptationSet}]
function ksRepresentations(playUrls) {
  const pick = (x) => (x && x.adaptationSet && Array.isArray(x.adaptationSet.representation)) ? x.adaptationSet.representation : []
  if (Array.isArray(playUrls)) return { h264: pick(playUrls[0]), hevc: [] }
  if (playUrls && typeof playUrls === "object") return { h264: pick(playUrls.h264), hevc: pick(playUrls.hevc) }
  return { h264: [], hevc: [] }
}

/** 直播间里有没有能放的地址（FLV 档位或 HLS） */
function ksHasStreams(stream) {
  const reps = ksRepresentations(stream && stream.playUrls)
  const any = (list) => list.some((r) => r && r.hidden !== true && ksStr(r.url))
  return any(reps.h264) || any(reps.hevc) || !!ksStr(stream && stream.hlsPlayUrl)
}

// FLV / HLS 文件名里的档位：…_GameAvcFhdL3Lto.flv → "Fhd"（不含 L 序号和后缀），认不出时为 ""
function ksFileClass(url) {
  const path = String(url || "").split("?")[0]
  const m = path.match(/(?:Avc|Hevc)([A-Z0-9][A-Za-z0-9]*?)L\d+[A-Za-z0-9]*\.(?:flv|m3u8)$/)
  return m ? m[1] : ""
}

// 文件档位的高低；不认识的档位为 0
const KS_CLASS_RANK = { Sd: 1, Hd: 2, Fhd: 3 }
// 同档位不同 level 实测画质相同、可以互作线路的文件档位（Fhd 的 L0 和 L3 / L4 是不同的画质）
const KS_FOLD_CLASSES = ["Sd", "Hd"]

/** 房间页（或 websocketinfo）里的弹幕服务器地址：websocketUrls / webSocketAddresses / websocketInfo 下的 ws(s) 地址 */
function ksWsUrls(roots) {
  const keys = ["websocketurls", "websocketaddresses", "websocketinfo"]
  const out = []
  const seen = new Set()
  const visited = new Set()
  const scan = (v, inKey, depth) => {
    if (v === null || v === undefined || depth > 8) return
    if (typeof v === "string") {
      const s = v.trim()
      if (inKey && /^wss?:\/\/[^\s\/]+/i.test(s) && !seen.has(s)) {
        seen.add(s)
        out.push(s)
      }
      return
    }
    if (typeof v !== "object" || visited.has(v)) return
    visited.add(v)
    if (Array.isArray(v)) {
      for (const x of v) scan(x, inKey, depth + 1)
      return
    }
    for (const k of Object.keys(v)) scan(v[k], inKey || keys.includes(k.toLowerCase()), depth + 1)
  }
  for (const r of roots) scan(r, false, 0)
  return out
}

/** 弹幕 token：liveroom.token，没有时找 token / websocketToken / wsToken（键名不分大小写） */
function ksWsToken(roots) {
  const first = roots[0]
  if (first && typeof first === "object" && typeof first.token === "string" && first.token.trim()) return first.token.trim()
  const keys = ["token", "websockettoken", "wstoken"]
  const visited = new Set()
  let found = ""
  const walk = (v, depth) => {
    if (found || !v || typeof v !== "object" || depth > 8 || visited.has(v)) return
    visited.add(v)
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1)
      return
    }
    for (const k of Object.keys(v)) {
      const x = v[k]
      if (keys.includes(k.toLowerCase()) && typeof x === "string" && x.trim()) {
        found = x.trim()
        return
      }
      if (x && typeof x === "object") walk(x, depth + 1)
    }
  }
  for (const r of roots) walk(r, 0)
  return found
}

/** websocketinfo 的 Kww 请求头：decodeURIComponent(kwfv1) + "###ssrc"；Cookie 里没有时用用户粘贴的 */
function ksKww(cookieValue, pasted) {
  let v = ksStr(cookieValue)
  if (!v) {
    v = ksStr(pasted).replace(/^kwfv1\s*=\s*/i, "").replace(/^["']+|["']+$/g, "").trim()
    if (!v) return ""
    if (v.endsWith("###ssrc")) return v
  }
  let decoded = v
  try {
    decoded = decodeURIComponent(v)
  } catch (e) { }
  return decoded + "###ssrc"
}

// ---------------- 表情 ----------------

const KS_EMOTE_CODE = /^\[[^\[\]\n]{1,16}\]$/

/** {"[名字]": 地址} → 只留 [..] 形式的名字和 https 地址 */
function ksEmoteTable(obj) {
  if (typeof obj === "string") {
    try {
      obj = JSON.parse(obj)
    } catch (e) {
      return {}
    }
  }
  const out = {}
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out
  for (const code of Object.keys(obj)) {
    if (!KS_EMOTE_CODE.test(code)) continue
    const url = ksHttps(obj[code])
    if (url) out[code] = url
  }
  return out
}

/** 房间页里的表情表：pcConfig.pcConfig.config["pcLive.webConfig.emojiPanel"] */
function ksStateEmoji(state) {
  const pc = state && state.pcConfig
  const cfg = (pc && pc.pcConfig && pc.pcConfig.config) || (pc && pc.config)
  if (!cfg || typeof cfg !== "object") return {}
  return ksEmoteTable(cfg["pcLive.webConfig.emojiPanel"])
}

/** 文字里出现的表情（每个一次，最多 50 个） */
function ksEmotesIn(text, table) {
  const out = []
  if (!table || typeof table !== "object") return out
  const seen = new Set()
  const re = /\[[^\[\]\n]{1,16}\]/g
  let m
  while ((m = re.exec(String(text))) && out.length < 50) {
    const code = m[0]
    if (seen.has(code) || !Object.prototype.hasOwnProperty.call(table, code)) continue
    const url = table[code]
    if (typeof url !== "string" || !url) continue
    seen.add(code)
    out.push({ text: code, url })
  }
  return out
}

function ksChat(user, text, userId, face, table) {
  const m = { type: "chat", user: user || "快手用户", text }
  if (userId) m.userId = userId
  if (face) m.face = face
  const emotes = ksEmotesIn(text, table)
  if (emotes.length) m.emotes = emotes
  return m
}

// ---------------- 手机网页的弹幕接口 ----------------

function ksFeedError(text) {
  const e = new Error(text)
  e.ksUnreadable = true
  return e
}

/**
 * 一次 wap/live/feed 的返回：{ cursor, cycle（秒）, online（数字或 null）, comments: [{ key, user, userId, face, text, time }] }。
 * 读不出时抛错（ksUnreadable，换主机再试）；result 不是 1 时抛 ksRefused（不换主机）。
 */
function ksParseFeed(text) {
  let p = text
  try {
    // 响应本身是 JSON；里面可能还有最多三层 JSON 字符串
    for (let i = 0; i < 4 && typeof p === "string"; i++) p = JSON.parse(p)
  } catch (e) {
    throw ksFeedError("快手弹幕接口返回的不是 JSON")
  }
  if (p && typeof p === "object" && !Array.isArray(p) && p.data && typeof p.data === "object" && !Array.isArray(p.data)) p = p.data
  if (!p || typeof p !== "object" || Array.isArray(p)) throw ksFeedError("快手弹幕接口返回的内容格式不对")
  const result = ksInt(p.result)
  if (result !== 1) {
    const e = new Error(`快手弹幕接口拒绝了请求（result ${result === null ? "为空" : result}）`)
    e.ksRefused = true
    e.ksResult = result
    throw e
  }
  let cycle = ksInt(p.pullCycleSeconds)
  if (cycle === null) cycle = 3
  cycle = Math.min(10, Math.max(1, cycle))
  const watching = ksStr(p.currentWatchingCount)
  const comments = []
  for (const f of Array.isArray(p.liveStreamFeeds) ? p.liveStreamFeeds : []) {
    if (!f || typeof f !== "object" || ksStr(f.type).toLowerCase() !== "comment") continue
    const content = ksStr(f.content)
    if (!content) continue
    const a = f.author && typeof f.author === "object" ? f.author : {}
    const user = ksStr(a.userName)
    const userId = ksStr(a.userId)
    const time = ksInt(f.time)
    const id = ksStr(f.id)
    comments.push({
      key: id ? "id:" + id : `${userId || user}\u0000${time === null ? "" : time}\u0000${content}`,
      user, userId, face: ksHttps(a.headurl), text: content, time,
    })
  }
  return { cursor: ksStr(p.cursor), cycle, online: watching ? ksCount(watching) : null, comments }
}

/** 第 n 次连续失败后等几“秒”：1、2、4、8、8… */
function ksFeedBackoff(failures) {
  return Math.min(8, Math.pow(2, Math.max(0, failures - 1)))
}

/** 同一场直播的去重记录（最后一次轮询后 seenTtl 之内重连沿用；每次轮询都刷新 at） */
function ksSeenStore(liveStreamId) {
  const now = Date.now()
  for (const [k, v] of ksFeedSeen) if (now - v.at > KS_T.seenTtl) ksFeedSeen.delete(k)
  let s = ksFeedSeen.get(liveStreamId)
  if (!s) {
    s = { keys: new Map(), at: now }
    ksFeedSeen.set(liveStreamId, s)
  }
  s.at = now
  return s
}

/** 记下一条弹幕；发过的返回 false */
function ksSeenAdd(store, key) {
  if (store.keys.has(key)) return false
  store.keys.set(key, 1)
  while (store.keys.size > 600) store.keys.delete(store.keys.keys().next().value)
  return true
}

// ---------------- WebSocket 弹幕 ----------------

function ksPageId() {
  const cs = "useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict"
  let s = ""
  for (let i = 0; i < 16; i++) s += cs[Math.floor(Math.random() * cs.length)]
  return s + "_" + Date.now()
}

function ksColor(v) {
  const s = ksStr(v).replace(/^#/, "")
  if (/^[0-9a-fA-F]{6}$/.test(s)) return parseInt(s, 16)
  if (/^[0-9a-fA-F]{8}$/.test(s)) return parseInt(s.slice(2), 16)
  return undefined
}

// 不用 instanceof：运行环境给的 Uint8Array 不一定来自脚本自己的全局对象
function ksIsBytes(v) {
  return v !== null && typeof v === "object" && ArrayBuffer.isView(v)
}

function ksField(msg, no) {
  const v = msg[no]
  return v && v.length ? v[0] : undefined
}

function ksText(msg, no) {
  const v = ksField(msg, no)
  return ksIsBytes(v) ? Proto.str(v) : ""
}

function ksSocketMessage(payloadType, payload) {
  const w = new Proto.Writer()
  w.varint(1, payloadType)
  w.bytes(3, payload)
  return w.finish()
}

/** 进房包（payloadType 200）：只有 token、liveStreamId、pageId，不写值为 0 的字段 3、4 */
function ksEnterRoom(token, liveStreamId, pageId) {
  const enter = new Proto.Writer()
  enter.string(1, token)
  enter.string(2, liveStreamId)
  enter.string(7, pageId)
  return ksSocketMessage(200, enter.finish())
}

class KuaishouLive extends LiveSource {
  key = "kuaishou"
  name = "快手直播"
  version = "1.1.0"
  url = "https://gist.githubusercontent.com/NishinoAkii/7ef617aacd2b81be3a337db6ae33cdaa/raw/kuaishou.live.js"
  description = "推荐、分类、搜索、播放（含 4K）、弹幕和在线人数（游客轮询手机网页接口，登录后用 WebSocket）、弹幕表情"
  apiVersion = 1
  icon = "https://static.yximgs.com/udata/pkg/WEB-LIVE/kwai_icon.8f6787d8.ico"
  // *.gifshow.com：m.gifshow.com 的弹幕轮询和 websocketinfo 给出的弹幕服务器（livejs-ws-group*.gifshow.com）；
  // livev.m.chenzhongtech.com：弹幕轮询；log-sdk.ksapisrv.com：设备上报
  domains = [
    "live.kuaishou.com",
    "v.kuaishou.com",
    "*.kuaishou.com",
    "*.gifshow.com",
    "livev.m.chenzhongtech.com",
    "log-sdk.ksapisrv.com",
  ]
  links = [
    "live\\.kuaishou\\.com/u/([A-Za-z0-9_\\-]+)",
    "live\\.kuaishou\\.com/profile/([A-Za-z0-9_\\-]+)",
    "chenzhongtech\\.com/fw/live/([A-Za-z0-9_\\-]+)",
    "gifshow\\.com/fw/live/([A-Za-z0-9_\\-]+)",
    "(v\\.kuaishou\\.com/[A-Za-z0-9]+)",
  ]

  // 网页登录（App.features 含 "login" 的 App 读它；旧版 App 忽略）。没有用真实账号测试过
  login = {
    url: "https://live.kuaishou.com/",
    cookieUrl: "https://live.kuaishou.com/",
    cookieNames: ["kuaishou.live.web_st", "kuaishou.server.web_st", "kuaishou.live.web_at", "passToken"],
    tip: "登录是可选的。登录后弹幕改用网页的 WebSocket 连接，推荐、搜索、直播间页面等请求也带该账号的 Cookie；未登录时弹幕通过手机网页接口获取。登录 Cookie 只保存在本机",
  }

  // 设置项（App.features 含 "settings" 的 App 显示）
  settings = [
    {
      key: "kwfv1",
      type: "text",
      label: "kwfv1（可选）",
      placeholder: "可不填",
      description: "登录后请求弹幕凭证时使用。网页把它存在浏览器的 localStorage 里，App 登录时可能取不到，可以从浏览器复制后粘贴到这里；Cookie 里已有 kwfv1 时不用填写",
    },
  ]

  // 列表里见过的标题 / 人数（房间页没有），按快手号记
  _seen = {}
  _didChecked = false
  _cursors = {}
  _hotSeen = null
  // 请求排队：等待中的 { fn, resolve, reject, low, startBy }、进行中的个数、下一个最早的开始时间
  _q = []
  _running = 0
  _nextStart = 0
  _pumpTimer = 0
  _pumpAt = 0
  // 冷却（Storage "cooldown" 的内存副本）：{ 类别: { until, why } }；类别 page:<快手号> 只管这一个直播间
  _cool = null
  // 换匿名会话后要修补的设备 Cookie：{ old: { 名字: 原来的值 }, did: 新生成的备用 did }
  _repair = null
  // 冷却中可以沿用的结果
  _apiCache = new Map()
  _pageCache = new Map()
  // 当前匿名会话的浏览器标识
  _identP = null
  _reportBusy = false

  // ---------------- 测试用 ----------------

  /** 改小等待时间（只给单元测试用） */
  timingForTest(t) {
    Object.assign(KS_T, t || {})
    return Object.assign({}, KS_T)
  }

  /** 纯函数自检（单元测试、检查工具用，不发请求） */
  parseForTest(kind, input) {
    switch (kind) {
      case "count": return ksCount(input)
      case "feed": {
        try {
          return ksParseFeed(input)
        } catch (e) {
          return { error: ksErr(e), refused: !!e.ksRefused, unreadable: !!e.ksUnreadable }
        }
      }
      case "backoff": return ksFeedBackoff(input)
      case "enterRoom": return Bytes.toBase64(ksEnterRoom(input.token, input.liveStreamId, input.pageId))
      case "stateEmoji": return ksStateEmoji(input)
      case "emojiPanel": return ksEmoteTable(input)
      case "emotesIn": return ksEmotesIn(input.text, input.table)
      case "kww": return ksKww(input.cookie, input.pasted)
      case "wsUrls": return ksWsUrls(input)
      case "wsToken": return ksWsToken(input)
      case "rateLimit": return ksIsRateLimit(input.result, input.text)
      case "identity": return ksIdentity(input)
      case "pickIdentity": return ksPickIdentity(input)
      case "deviceReport": return ksDeviceReport(input.did, ksIdentity(input.identity), input.game, input.now)
      case "repairCookies": return ksRepairCookies(input.header, input.old, input.did)
    }
    return null
  }

  // ---------------- 通用请求 ----------------

  async _loggedIn() {
    try {
      return ksLoggedInBy(await Http.getCookies(KS_ORIGIN + "/"))
    } catch (e) {
      return false
    }
  }

  // 设备号 did：优先用快手下发的（网页首次响应的 Set-Cookie），存进 Storage；Cookie 丢了就写回；
  // 第一次响应后仍没有，就按网页的格式（web_ + 32 位十六进制）生成并固定下来。
  // 登录着时罐里的 did 属于账号，不读、不写
  async _ensureDid(afterResponse) {
    if (this._didChecked) return
    try {
      const cookies = await Http.getCookies(KS_ORIGIN + "/")
      if (ksLoggedInBy(cookies)) return
      const did = ksCookieValue(cookies, "did")
      const saved = ksStr(await Storage.get("did"))
      if (did) {
        if (did !== saved) await Storage.set("did", did)
        this._didChecked = true
      } else if (saved) {
        await Http.setCookies(KS_ORIGIN + "/", `did=${saved}`)
        this._didChecked = true
      } else if (afterResponse) {
        const made = `web_${ksHex(32)}`
        await Http.setCookies(KS_ORIGIN + "/", `did=${made}`)
        await Storage.set("did", made)
        this._didChecked = true
      }
    } catch (e) {
      this._didChecked = true
      log("did 处理失败", ksErr(e))
    }
  }

  /** 当前匿名会话的浏览器标识（Storage 里没有时随机选一个存下） */
  _ident() {
    if (!this._identP) {
      this._identP = (async () => {
        let saved = null
        try {
          saved = await Storage.get("identity")
        } catch (e) { }
        if (ksValidIdentity(saved)) return ksIdentity(saved)
        const id = ksPickIdentity("")
        try {
          await Storage.set("identity", id.saved)
        } catch (e) { }
        return id
      })()
    }
    return this._identP
  }

  /**
   * 丢掉匿名会话（只在没登录时；登录状态在这里再读一次，排队期间用户可能刚登录）：
   * 设备 Cookie 改写为空值，Storage 里的 did 去掉，换一个浏览器标识。返回是否换了。
   * 脚本接口不能删除 Cookie：live.kuaishou.com 上的改写为空值（只改原来有值的那几个），kuaishou.com 上的
   * 改写为只属于 kuaishou.com 的空值（不再发往 live.kuaishou.com）。下一次 live.kuaishou.com 的响应之后
   * 由 _repairCookies 把还是空值的补上，不留空值
   */
  async _dropSession() {
    if (await this._loggedIn()) return false
    const old = await this._ident().catch(() => null)
    let header = ""
    try {
      header = await Http.getCookies(KS_ORIGIN + "/")
    } catch (e) { }
    const had = {}
    for (const name of KS_DEVICE_COOKIES) {
      const v = ksCookieValue(header, name)
      if (v) had[name] = v
    }
    const names = Object.keys(had)
    if (names.length) {
      const blank = names.map((n) => n + "=").join("; ")
      this._repair = { old: had, did: `web_${ksHex(32)}`, at: Date.now() }
      try {
        await Storage.set("cookieRepair", this._repair)
      } catch (e) { }
      try {
        await Http.setCookies(KS_ORIGIN + "/", blank)
        await Http.setCookies(KS_COOKIE_PARENT, blank)
      } catch (e) {
        log("改写设备 Cookie 失败", ksErr(e))
      }
    }
    try {
      await Storage.remove("did")
    } catch (e) { }
    const next = ksPickIdentity(old ? old.key : "")
    this._identP = Promise.resolve(next)
    try {
      await Storage.set("identity", next.saved)
    } catch (e) { }
    this._didChecked = false
    return true
  }

  /**
   * 换会话之后发出的第一个 live.kuaishou.com 请求有了响应：还是空值的设备 Cookie 补上（见 ksRepairCookies）。
   * sentAt：这个请求发出的时间（换会话之前发出的请求，即使在换会话之后返回，也不算）
   */
  async _repairCookies(sentAt) {
    let r = this._repair
    if (r === null) {
      try {
        r = await Storage.get("cookieRepair")
      } catch (e) { }
      this._repair = r && typeof r === "object" && r.old ? r : false
      r = this._repair
    }
    if (!r || sentAt < (Number(r.at) || 0)) return
    this._repair = false
    try {
      await Storage.remove("cookieRepair")
    } catch (e) { }
    try {
      const header = await Http.getCookies(KS_ORIGIN + "/")
      if (ksLoggedInBy(header)) return
      const fix = ksRepairCookies(header, r.old, r.did)
      if (fix) await Http.setCookies(KS_ORIGIN + "/", fix)
    } catch (e) {
      log("修补设备 Cookie 失败", ksErr(e))
    }
  }

  async _loadCool() {
    if (this._cool) return
    let c = null
    try {
      c = await Storage.get("cooldown")
    } catch (e) { }
    if (!this._cool) this._cool = c && typeof c === "object" && !Array.isArray(c) ? c : {}
  }

  /**
   * 冷却还剩多久和原因 { left, why }。存下的截止时间比现在加 cooldown 还晚（设备时钟曾经调快）时，
   * 改成现在加 cooldown 并存回去：最多再等一个 cooldown，不会一直挡着
   */
  async _cooldown(kind) {
    await this._loadCool()
    const v = this._cool[kind]
    let until = v && typeof v === "object" ? Number(v.until) || 0 : Number(v) || 0
    const why = v && typeof v === "object" ? ksStr(v.why) || "limit" : "limit"
    const now = Date.now()
    if (until - now > KS_T.cooldown) {
      until = now + KS_T.cooldown
      this._cool[kind] = { until, why }
      try {
        await Storage.set("cooldown", this._cool)
      } catch (e) { }
    }
    return { left: Math.max(0, until - now), why }
  }

  /** why：limit 限流、risk 风控（验证码等）、unreadable 页面读不出来 */
  async _startCooldown(kind, why) {
    await this._loadCool()
    const now = Date.now()
    for (const k of Object.keys(this._cool)) {
      const v = this._cool[k]
      const until = v && typeof v === "object" ? Number(v.until) || 0 : Number(v) || 0
      if (until <= now) delete this._cool[k]
    }
    this._cool[kind] = { until: now + KS_T.cooldown, why: why || "limit" }
    // 单个直播间的冷却最多记 50 个
    const rooms = Object.keys(this._cool).filter((k) => k.startsWith("page:"))
    if (rooms.length > 50) {
      rooms.sort((a, b) => this._cool[a].until - this._cool[b].until)
      for (const k of rooms.slice(0, rooms.length - 50)) delete this._cool[k]
    }
    log(`快手${why === "risk" ? "风控" : why === "unreadable" ? "页面读不出来" : "限流"}：${kind} 类请求暂停 ${Math.round(KS_T.cooldown / 1000)} 秒`)
    try {
      await Storage.set("cooldown", this._cool)
    } catch (e) { }
  }

  /**
   * live.kuaishou.com 的请求排队：最多 inflight 个同时进行，两次开始之间至少隔 gap 毫秒再加 0～jitter 的随机。
   * 前台的请求（直播间、播放、搜索、列表、弹幕）排在后台的开播状态查询（ctx.low）前面。
   * 排队超过 queueWait、或者这次调用剩下的时间不到 minLeft 还没开始的不再发（报“请求较多”），
   * 所以调用已经超时失败以后，它的请求不会再发出去；最多排 queueMax 个。
   */
  _paced(fn, ctx) {
    ctx = ctx || {}
    return new Promise((resolve, reject) => {
      const low = !!ctx.low
      if (this._q.length >= KS_T.queueMax) {
        // 排满了：后台请求直接报忙；前台请求挤掉最后排进来的一个后台请求
        let j = -1
        if (!low) {
          for (let i = this._q.length - 1; i >= 0; i--) {
            if (this._q[i].low) {
              j = i
              break
            }
          }
        }
        if (j < 0) {
          reject(ksBusyError())
          return
        }
        this._q.splice(j, 1)[0].reject(ksBusyError())
      }
      let startBy = Date.now() + KS_T.queueWait
      if (ctx.until) startBy = Math.min(startBy, ctx.until - KS_T.minLeft)
      if (ctx.startBy) startBy = Math.min(startBy, ctx.startBy)
      this._q.push({ fn, resolve, reject, low, startBy, alive: typeof ctx.alive === "function" ? ctx.alive : null })
      this._pump()
    })
  }

  _pump() {
    const now = Date.now()
    for (let i = this._q.length - 1; i >= 0; i--) {
      const e = this._q[i]
      if (now > e.startBy || (e.alive && !e.alive())) this._q.splice(i, 1)[0].reject(ksBusyError())
    }
    while (this._q.length && this._running < KS_T.inflight && Date.now() >= this._nextStart) {
      let i = this._q.findIndex((e) => !e.low)
      if (i < 0) i = 0
      const e = this._q.splice(i, 1)[0]
      this._running++
      this._nextStart = Date.now() + KS_T.gap + Math.random() * KS_T.jitter
      Promise.resolve()
        .then(e.fn)
        .then(e.resolve, e.reject)
        .finally(() => {
          this._running--
          this._pump()
        })
    }
    if (!this._q.length) return
    // 下一次能开始的时间，或者最早的截止时间
    let at = Infinity
    for (const e of this._q) at = Math.min(at, e.startBy + 1)
    if (this._running < KS_T.inflight) at = Math.min(at, this._nextStart)
    if (this._pumpTimer && this._pumpAt <= at) return
    if (this._pumpTimer) clearTimeout(this._pumpTimer)
    this._pumpAt = at
    this._pumpTimer = setTimeout(() => {
      this._pumpTimer = 0
      this._pump()
    }, Math.max(0, at - Date.now()))
  }

  /**
   * kind：发往 live.kuaishou.com 的请求的冷却类别（page / list / search / wsinfo / emoji），有它时排队、检查冷却。
   * ctx：{ until（这次调用的期限）, low（后台）, startBy（最晚开始时间）, alive（弹幕会话还在：结束后不再发） }
   */
  async _request(opts, kind, ctx) {
    if (!kind) return this._send(opts, ctx)
    const c = await this._cooldown(kind)
    if (c.left > 0) throw ksLimitError(c.left, c.why)
    return this._paced(async () => {
      // 排队期间可能刚进入冷却
      const still = await this._cooldown(kind)
      if (still.left > 0) throw ksLimitError(still.left, still.why)
      return this._send(opts, ctx)
    }, ctx)
  }

  async _send(opts, ctx) {
    await this._ensureDid(false)
    const until = ctx && ctx.until ? ctx.until : 0
    // 每次请求最多 8 秒，也不超过这次调用剩下的时间
    const timeout = () => Math.max(1000, Math.min(opts.timeout || 8000, until ? until - Date.now() : Infinity))
    let res
    let sentAt = Date.now()
    try {
      res = await Http.request(Object.assign({}, opts, { timeout: timeout() }))
    } catch (e) {
      // 代理换出口时偶尔会断一次连接，隔一秒重试一次（这次调用剩下的时间够用时）
      if (until && until - Date.now() < KS_T.netRetry + KS_T.minLeft) throw new Error("连接快手失败：" + ksErr(e))
      await ksSleep(KS_T.netRetry)
      sentAt = Date.now()
      try {
        res = await Http.request(Object.assign({}, opts, { timeout: timeout() }))
      } catch (e2) {
        throw new Error("连接快手失败：" + ksErr(e2))
      }
    }
    if (String(opts.url).startsWith(KS_ORIGIN)) {
      await this._repairCookies(sentAt)
      if (!this._didChecked) await this._ensureDid(true)
    }
    return res
  }

  async _headers(referer, json) {
    const id = await this._ident()
    const h = Object.assign({ "user-agent": id.ua }, id.hints)
    h["accept-language"] = "zh-CN,zh;q=0.9"
    h.referer = referer || KS_ORIGIN + "/"
    if (json) {
      h.accept = "application/json, text/plain, */*"
      h["sec-fetch-dest"] = "empty"
      h["sec-fetch-mode"] = "cors"
      h["sec-fetch-site"] = "same-origin"
    } else {
      h.accept = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8"
      h["sec-fetch-dest"] = "document"
      h["sec-fetch-mode"] = "navigate"
      h["sec-fetch-site"] = "same-origin"
      h["sec-fetch-user"] = "?1"
      h["upgrade-insecure-requests"] = "1"
    }
    return h
  }

  /** live_api 接口。opts：{ headers（另加的请求头）, noCache（冷却、排满时不用之前的结果）, ctx（调用的期限，见 _request） } */
  async _api(path, query, referer, opts) {
    opts = opts || {}
    const kind = ksApiKind(path)
    const key = path + "?" + JSON.stringify(query || {})
    const cached = () => {
      const hit = !opts.noCache && this._apiCache.get(key)
      return hit ? hit.data : null
    }
    const headers = Object.assign(await this._headers(referer, true), opts.headers || {})
    let res
    try {
      res = await this._request({ url: KS_ORIGIN + path, query, headers, responseType: "text" }, kind, opts.ctx || ksCtx())
    } catch (e) {
      if (e.ksLimited || e.ksBusy) {
        const hit = cached()
        if (hit) return hit
      }
      throw e
    }
    // 限流：这一类请求进入冷却；本次运行里取到过同一个请求的结果时用它
    const limited = async (err) => {
      await this._startCooldown(kind, "limit")
      const hit = cached()
      if (hit) {
        log(`${path} 被限流，用之前取到的结果`)
        return hit
      }
      throw err
    }
    if (res.status === 429) return limited(new Error("快手：请求过快（HTTP 429），请稍后再试"))
    if (res.status === 403) throw new Error(`快手拒绝了请求（HTTP ${res.status}），请稍后再试`)
    if (res.status < 200 || res.status >= 300) throw new Error(`快手接口出错（HTTP ${res.status}）`)
    let json
    try {
      json = JSON.parse(res.body)
    } catch (e) {
      if (ksRateLimitText(String(res.body || "").slice(0, 4000))) return limited(ksResultError(2))
      throw new Error("快手返回了无法解析的内容（可能触发了验证），请稍后再试")
    }
    const data = json && typeof json === "object" ? (json.data ?? json) : null
    if (!data || typeof data !== "object") throw new Error("快手返回了空数据")
    if (data.result !== undefined && data.result !== 1) {
      const err = ksResultError(data.result, data.error_msg)
      err.ksResult = data.result
      if (ksIsRateLimit(data.result, data.error_msg)) return limited(err)
      throw err
    }
    if (!opts.noCache) {
      this._apiCache.set(key, { at: Date.now(), data })
      while (this._apiCache.size > 60) this._apiCache.delete(this._apiCache.keys().next().value)
    }
    return data
  }

  _remember(item) {
    const id = ksStr(item?.author?.id)
    if (!id) return
    this._seen[id] = {
      title: ksStr(item.caption),
      online: ksCount(item.watchingCount),
      cover: ksStr(item.poster),
      at: Date.now(),
    }
  }

  _roomItem(item) {
    if (!item || typeof item !== "object") return null
    const author = item.author || {}
    const roomId = ksStr(author.id)
    if (!roomId) return null
    this._remember(item)
    return {
      roomId,
      title: ksStr(item.caption) || ksStr(item.gameInfo?.name) || `${ksStr(author.name)}的直播间`,
      cover: ksStr(item.poster) || ksStr(author.avatar),
      userName: ksStr(author.name),
      online: ksCount(item.watchingCount),
    }
  }

  _roomList(list, seen) {
    const rooms = []
    for (const item of Array.isArray(list) ? list : []) {
      const r = this._roomItem(item)
      if (!r) continue
      if (seen) {
        if (seen.has(r.roomId)) continue
        seen.add(r.roomId)
      }
      rooms.push(r)
    }
    return rooms
  }

  // ---------------- 列表 ----------------

  async recommend(page) {
    page = Math.max(1, Number(page) || 1)
    if (page === 1) {
      this._hotSeen = new Set()
      this._cursors.hot = { 1: "" }
    }
    const seen = this._hotSeen || (this._hotSeen = new Set())
    const cursor = (this._cursors.hot && this._cursors.hot[page]) || ""
    const data = await this._api("/live_api/hot/list", { type: "HOT", filterType: 0, page, pageSize: 24, cursor }, undefined, { ctx: ksCtx() })
    if (!this._cursors.hot) this._cursors.hot = {}
    this._cursors.hot[page + 1] = ksStr(data.cursor)
    const rooms = this._roomList(data.list, seen)
    // 翻页偶尔会重复上一页的内容，去重后一个不剩就当作没有更多
    return { hasMore: !!data.hasMore && rooms.length > 0, rooms }
  }

  /**
   * 分类：Storage 缓存（取全的一天；没取全的、或者取不全时沿用的旧缓存只算 partialCache 那么久）。
   * 每一页在开始请求前看期限：categoryWait 之后不再开始新的一页（排队中的也不再发）
   */
  async categories() {
    let cached = null
    try {
      cached = await Storage.get("categories")
    } catch (e) { }
    const usable = cached && Array.isArray(cached.list) && cached.list.length ? cached : null
    const fresh = (c) => (Number(c.until) || (Number(c.at) || 0) + KS_DAY) > Date.now()
    if (usable && fresh(usable)) return usable.list
    const ctx = ksCtx()
    ctx.startBy = Date.now() + KS_T.categoryWait
    let complete = true
    let limitErr = null
    const fetchType = async ([id, name]) => {
      const children = []
      const ids = new Set()
      for (let page = 1; page <= 3; page++) {
        let data
        try {
          data = await this._api("/live_api/category/data", { type: id, page, size: 50 }, undefined, { ctx })
        } catch (e) {
          complete = false
          if (e.ksLimited || ksIsRateLimit(e.ksResult, "")) limitErr = e
          if (page === 1) log(`分类 ${name} 获取失败`, ksErr(e))
          break
        }
        for (const c of data.list || []) {
          const cid = ksStr(c.id)
          if (!cid || ids.has(cid)) continue
          ids.add(cid)
          children.push({ id: cid, name: ksStr(c.name), pic: ksStr(c.iconUrl) || ksStr(c.poster) })
        }
        if (!data.hasMore || !(data.list || []).length) break
      }
      return { id, name, children }
    }
    const list = await Promise.all(KS_TYPES.map(fetchType))
    const ok = list.filter((x) => x.children.length)
    const keep = async (value) => {
      try {
        await Storage.set("categories", value)
      } catch (e) { }
    }
    if (complete && ok.length === list.length) {
      await keep({ at: Date.now(), until: Date.now() + KS_DAY, list })
      return list
    }
    // 没取全：有旧的完整缓存就接着用它，否则用这次取到的；都只缓存一小会儿，不在每次打开时重新取
    if (usable && !usable.partial) {
      await keep({ at: usable.at, until: Date.now() + KS_T.partialCache, list: usable.list })
      return usable.list
    }
    if (ok.length) {
      await keep({ at: Date.now(), until: Date.now() + KS_T.partialCache, list, partial: true })
      return list
    }
    if (usable) return usable.list
    if (limitErr) throw limitErr
    throw new Error("快手分类获取失败，请稍后再试")
  }

  /** ctx：搜索里调用时沿用搜索的期限 */
  async categoryRooms(category, page, ctx) {
    ctx = ctx || ksCtx()
    page = Math.max(1, Number(page) || 1)
    const id = ksStr(category && category.id)
    if (!id) throw new Error("分类无效")
    const parent = ksStr(category.parentId)
    const nonGame = KS_NON_GAME.includes(parent) || id.length >= 7
    if (!nonGame) {
      const data = await this._api("/live_api/gameboard/list", { filterType: 0, pageSize: 20, gameId: id, page }, undefined, { ctx })
      const rooms = this._roomList(data.list)
      return { hasMore: !!data.hasMore && rooms.length > 0, rooms }
    }
    const key = "ng:" + id
    if (page === 1) this._cursors[key] = { 1: "", seen: new Set() }
    const state = this._cursors[key] || (this._cursors[key] = { seen: new Set() })
    if (page > 1 && state[page] === undefined) return { hasMore: false, rooms: [] }
    const data = await this._api("/live_api/non-gameboard/list", {
      filterType: 0, pageSize: 20, gameId: id, keyword: "", cursor: state[page] || "",
    }, undefined, { ctx })
    state[page + 1] = ksStr(data.cursor)
    const rooms = this._roomList(data.list, state.seen)
    return { hasMore: !!data.hasMore && !!state[page + 1] && rooms.length > 0, rooms }
  }

  // ---------------- 搜索 ----------------

  async _overview(keyword, ctx) {
    const referer = `${KS_ORIGIN}/search/${encodeURIComponent(keyword)}`
    const data = await this._api("/live_api/search/overview", { keyword, ussid: "" }, referer, { ctx })
    const sections = Array.isArray(data.list) ? data.list : []
    return (type) => {
      const s = sections.find((x) => x && x.type === type)
      return s && Array.isArray(s.list) ? s.list : []
    }
  }

  async search(keyword, page) {
    keyword = ksStr(keyword)
    page = Math.max(1, Number(page) || 1)
    if (!keyword) return { hasMore: false, rooms: [] }
    const ctx = ksCtx()
    const referer = `${KS_ORIGIN}/search/${encodeURIComponent(keyword)}`
    const state = page === 1 ? (this._search = { keyword, category: null, seen: new Set() }) : this._search
    if (page > 1 && (!state || state.keyword !== keyword)) return { hasMore: false, rooms: [] }
    if (page > 1 && state.category) {
      const r = await this.categoryRooms(state.category, page, ctx)
      return { hasMore: r.hasMore, rooms: r.rooms.filter((x) => !state.seen.has(x.roomId) && state.seen.add(x.roomId)) }
    }
    try {
      const data = await this._api("/live_api/search/liveStream", { keyword, page, ussid: "" }, referer, { ctx })
      const rooms = this._roomList(data.list, state.seen)
      if (rooms.length || page > 1) return { hasMore: rooms.length > 0 && data.hasMore !== false, rooms }
    } catch (e) {
      if (page > 1) return { hasMore: false, rooms: [] }
      log("直播间搜索不可用，改用综合搜索", ksErr(e))
    }
    // 退路（游客常见）：综合搜索里的直播间 + 正在直播的主播 + 同名分类下的热门直播间
    const section = await this._overview(keyword, ctx)
    const rooms = this._roomList(section("liveStreams"), state.seen)
    for (const a of section("authors")) {
      const id = ksStr(a && a.id)
      if (!id || !a.living || state.seen.has(id)) continue
      state.seen.add(id)
      rooms.push({ roomId: id, title: `${ksStr(a.name)}的直播间`, cover: ksStr(a.avatar), userName: ksStr(a.name), online: 0 })
    }
    const cat = section("categories").find((c) => c && ksStr(c.categoryId))
    let hasMore = false
    if (cat) {
      const abbr = ksStr(cat.categoryAbbr)
      state.category = {
        id: ksStr(cat.categoryId),
        name: ksStr(cat.title),
        parentId: ["YL", "ZH", "KJ"].includes(abbr) ? "7" : "4",
      }
      try {
        const r = await this.categoryRooms(state.category, 1, ctx)
        for (const x of r.rooms) {
          if (state.seen.has(x.roomId)) continue
          state.seen.add(x.roomId)
          rooms.push(x)
        }
        hasMore = r.hasMore
      } catch (e) {
        log("分类直播间获取失败", ksErr(e))
      }
    }
    return { hasMore, rooms }
  }

  async searchAnchors(keyword, page) {
    keyword = ksStr(keyword)
    page = Math.max(1, Number(page) || 1)
    if (!keyword) return { hasMore: false, anchors: [] }
    const ctx = ksCtx()
    const referer = `${KS_ORIGIN}/search/${encodeURIComponent(keyword)}`
    const toAnchor = (a) => ({
      roomId: ksStr(a && a.id),
      userName: ksStr(a && a.name),
      avatar: ksStr(a && a.avatar),
      live: !!(a && a.living),
    })
    const data = await this._api("/live_api/search/author", {
      key: keyword, keyword, page, count: 15, ussid: "", lssid: "",
    }, referer, { ctx })
    const list = Array.isArray(data.list) ? data.list : []
    let anchors = list.map(toAnchor).filter((a) => a.roomId)
    if (!anchors.length && page === 1) {
      try {
        anchors = (await this._overview(keyword, ctx))("authors").map(toAnchor).filter((a) => a.roomId)
      } catch (e) { }
    }
    return { hasMore: list.length >= 15, anchors }
  }

  // ---------------- 房间 ----------------

  async _resolveRoomId(roomId) {
    let id = ksStr(roomId)
    const short = id.match(KS_SHORT)
    if (short) {
      // 分享短链按手机网页跳转：…/fw/live/<用户 id>?…（/u/ 页面也认这种 3x… id）
      const res = await this._request({
        url: `https://v.kuaishou.com/${short[1]}`,
        headers: { "user-agent": KS_UA_MOBILE },
        followRedirects: false,
      })
      const h = res.headers || {}
      let loc = h.location ?? h.Location ?? ""
      if (Array.isArray(loc)) loc = loc[0]
      loc = ksStr(loc)
      const m = loc.match(/\/(?:u|profile|fw\/live)\/([A-Za-z0-9_\-]+)/)
      if (!m) {
        if (/\/fw\/photo\/|short-video|\/photo\//.test(loc)) throw new Error("这个快手分享链接是作品，不是直播间")
        throw new Error("快手短链接无效或已过期")
      }
      id = m[1]
    }
    id = id.replace(/^@/, "")
    if (!KS_ID.test(id)) throw new Error("快手号格式不对")
    return id
  }

  /**
   * 请求一次房间页。返回 { page }，或 { limit, error }（限流），或 { risk, error }（验证码等风控），
   * 或 { unreadable, error }（读不出来）；其他错误（找不到、HTTP 出错、网络、请求较多）直接抛出
   */
  async _fetchRoomPage(id, flags, ctx) {
    const opts = {
      url: `${KS_ORIGIN}/u/${encodeURIComponent(id)}`,
      headers: await this._headers(KS_ORIGIN + "/", false),
    }
    if (flags.play) opts.play = true
    if (flags.guest) opts.guest = true
    const res = await this._request(opts, "page", ctx)
    if (res.status === 404) throw new Error("找不到这个快手号的直播间")
    if (res.status === 429) return { limit: true, error: new Error("快手：请求过快（HTTP 429），请稍后再试") }
    if (res.status === 401 || res.status === 403) {
      return { risk: true, error: new Error(`快手拒绝了请求（HTTP ${res.status}），可能要求验证，请稍后再试`) }
    }
    if (res.status < 200 || res.status >= 300) throw new Error(`快手直播间页面打开失败（HTTP ${res.status}）`)
    const html = String(res.body || "")
    const state = ksParseState(html)
    const room = state && state.liveroom
    const list = room && Array.isArray(room.playList) ? room.playList : []
    if (!list.length) {
      if (ksRateLimitText(html.slice(0, 20000))) return { limit: true, error: ksResultError(2) }
      if (/__CAPTCHA_INFO__\s*=\s*\[\s*\{/.test(html) || /captcha/i.test(html.slice(0, 3000))) {
        return { risk: true, error: new Error("快手要求完成验证码，请稍后再试（或先在浏览器里打开一次 live.kuaishou.com）") }
      }
      return { unreadable: true, error: new Error("快手直播间页面解析失败（网页结构可能变了）") }
    }
    const entry = list.find((x) => x && x.isLiving) || list[0]
    const et = entry && entry.errorType ? ksInt(entry.errorType.type) : null
    if (KS_LIMIT_TYPES.includes(et)) return { limit: true, error: ksResultError(et) }
    if (KS_RISK_TYPES.includes(et)) return { risk: true, error: ksResultError(et) }
    return { page: { id, room, entry, emoji: ksStateEmoji(state) } }
  }

  /**
   * 打开直播间网页。how：{ play（取清晰度、播放地址用：标 play）, guest（总按游客发）, low（后台的开播状态查询，
   * 排在别的请求后面）, ctx（沿用调用的期限） }。
   * 返回 { id, room, entry, emoji, loggedIn, withLogin（这一页带了登录）, cached（冷却中、请求较多时沿用的） }。
   * 风控、读不出来：没登录时换一个匿名会话再请求一次，登录着时按游客再请求一次。还不行时：风控让全部房间页
   * 冷却（提示要求验证），读不出来只让这一个直播间冷却。
   */
  async _roomPage(roomId, how) {
    how = how || {}
    const ctx = how.ctx || ksCtx(how.low)
    const id = await this._resolveRoomId(roomId)
    const loggedIn = await this._loggedIn()
    const asGuest = !!how.guest || (!!how.play && ksPlayLoginOff())
    let withLogin = loggedIn && !asGuest
    const cacheKey = () => id + (withLogin ? ":login" : ":guest")
    const fromCache = () => {
      const hit = this._pageCache.get(cacheKey())
      if (!hit || Date.now() - hit.at > KS_T.pageCache) return null
      return Object.assign({}, hit.page, { cached: true })
    }
    // 这个直播间的页面前不久读不出来：冷却中不再请求它
    const own = await this._cooldown("page:" + id)
    if (own.left > 0) {
      const hit = fromCache()
      if (hit) return hit
      throw ksLimitError(own.left, own.why)
    }
    let retried = false
    for (;;) {
      // 开关关着时标 guest（之后打开也按游客发），开着时标 play；带登录被风控后按游客重试也标 guest
      const guestNow = asGuest || (loggedIn && !withLogin)
      let r
      try {
        r = await this._fetchRoomPage(id, { play: !!how.play && !guestNow, guest: guestNow }, ctx)
      } catch (e) {
        if (e.ksLimited || e.ksBusy) {
          const hit = fromCache()
          if (hit) return hit
        }
        throw e
      }
      if (r.page) {
        const page = Object.assign(r.page, { loggedIn, withLogin })
        this._pageCache.set(cacheKey(), { at: Date.now(), page })
        while (this._pageCache.size > 20) this._pageCache.delete(this._pageCache.keys().next().value)
        return page
      }
      if (r.limit) {
        await this._startCooldown("page", "limit")
        const hit = fromCache()
        if (hit) return hit
        throw r.error
      }
      // 风控或读不出来
      if (!retried && !loggedIn) {
        retried = true
        // 排队期间用户可能刚登录：这时不动账号的 Cookie，只再试一次
        if (await this._dropSession()) {
          log("直播间页面被风控或读不出来，换一个匿名会话再试一次：" + ksErr(r.error))
        } else {
          log("直播间页面被风控或读不出来，刚登录，再试一次：" + ksErr(r.error))
        }
        continue
      }
      if (!retried && withLogin && ksFeature("playLogin")) {
        // 不动账号的 Cookie：按游客（guest）再请求一次（不认识 guest 的旧版 App 照常带登录，不再白请求）
        retried = true
        withLogin = false
        log("带登录的直播间页面被风控或读不出来，按游客再试一次：" + ksErr(r.error))
        continue
      }
      if (r.unreadable) await this._startCooldown("page:" + id, "unreadable")
      else await this._startCooldown("page", "risk")
      throw r.error
    }
  }

  async room(roomId) {
    const ctx = ksCtx()
    const page = await this._roomPage(roomId, { play: true, ctx })
    const { id, room, entry } = page
    if (entry.errorType) {
      const t = entry.errorType
      throw new Error(KS_RESULT[t.type] ? `快手：${KS_RESULT[t.type]}` : `快手：${ksStr(t.title) || "直播间无法访问"}`)
    }
    const author = entry.author || {}
    let stream = entry.liveStream || {}
    const game = entry.gameInfo || {}
    const principalId = ksStr(author.id) || id
    if (!ksStr(author.id) && !ksStr(author.name)) throw new Error("找不到这个快手号的直播间")
    const banned = author.bannedStatus || {}
    if (banned.banned || banned.isolate) throw new Error("快手：该主播账号已被封禁或不可见")
    const liveStreamId = ksStr(stream.id)
    const live = !!entry.isLiving && !!liveStreamId
    // 带登录的页面说在播却没有播放地址：按游客再取一次，用那一页的地址（弹幕凭证仍用带登录的这一页）
    if (live && page.withLogin && !ksHasStreams(stream) && ksFeature("playLogin")) {
      try {
        const g = await this._roomPage(principalId, { guest: true, ctx })
        const gs = (g.entry && g.entry.liveStream) || {}
        if (ksHasStreams(gs)) {
          log("带登录的直播间页面没有播放地址，用游客页面的")
          stream = Object.assign({}, stream, { playUrls: gs.playUrls, hlsPlayUrl: gs.hlsPlayUrl })
        }
      } catch (e) {
        log("按游客重取直播间页面失败", ksErr(e))
      }
    }
    if (page.emoji && Object.keys(page.emoji).length) await this._keepEmoji(page.emoji)
    // 匿名会话的设备上报（不等它；冷却中沿用的页面不算）
    if (!page.loggedIn && !page.cached) this._reportDevice(game).catch(() => { })
    const seen = this._seen[principalId] || this._seen[id] || {}
    const reps = ksRepresentations(stream.playUrls)
    // hidden 的档位网页不显示，这里也不用
    const shown = (list) => list.filter((r) => r && r.hidden !== true).map((r) => ({
      name: ksStr(r.name), level: Number(r.level) || 0, bitrate: Number(r.bitrate) || 0, url: ksStr(r.url),
    }))
    const name = ksStr(author.name)
    const title = (live && seen.title) || (live && ksStr(game.name) ? `${name} · ${ksStr(game.name)}` : `${name}的直播间`)
    return {
      roomId: principalId,
      title,
      cover: ksStr(stream.poster) || seen.cover || ksStr(author.avatar),
      userName: name,
      userAvatar: ksStr(author.avatar),
      online: live ? (seen.online || 0) : 0,
      live,
      introduction: ksStr(author.description),
      url: `${KS_ORIGIN}/u/${principalId}`,
      data: live ? {
        principalId,
        h264: shown(reps.h264),
        hevc: shown(reps.hevc),
        hls: ksStr(stream.hlsPlayUrl),
      } : null,
      danmakuData: live ? {
        principalId,
        liveStreamId,
        // 带登录取到的页面里有弹幕 token 和地址（游客的页面一般没有，也不用）
        withLogin: !!page.withLogin,
        token: page.withLogin ? ksWsToken([room, entry]) : "",
        websocketUrls: page.withLogin ? ksWsUrls([room, entry]) : [],
      } : null,
    }
  }

  // 关注列表刷新用：排在打开直播间、搜索、列表的请求后面
  async liveStatus(roomId) {
    const { entry } = await this._roomPage(roomId, { low: true })
    if (entry.errorType) {
      const t = ksInt(entry.errorType.type)
      if (t === 2 || t === 10 || t === 15 || t === 16 || t === 400002) throw ksResultError(t)
      return false
    }
    return !!entry.isLiving && !!ksStr(entry.liveStream && entry.liveStream.id)
  }

  /**
   * 匿名会话的设备上报：每个 did 最多一次（先记下再发），失败不重试；登录着时不发（这里再读一次登录状态）。
   * 和参考 App 一样用网页日志 SDK 的格式；设备信息取当前的浏览器标识
   */
  async _reportDevice(game) {
    if (this._reportBusy) return
    this._reportBusy = true
    try {
      const header = await Http.getCookies(KS_ORIGIN + "/")
      if (ksLoggedInBy(header)) return
      const did = ksCookieValue(header, "did")
      if (!did) return
      let done = ""
      try {
        done = ksStr(await Storage.get("reportedDid"))
      } catch (e) { }
      if (done === did) return
      await Storage.set("reportedDid", did)
      const ident = await this._ident()
      const body = ksDeviceReport(did, ident, { id: game && game.id, name: game && game.name }, Date.now())
      const headers = Object.assign({ "user-agent": ident.ua }, ident.hints, {
        accept: "*/*",
        origin: KS_ORIGIN,
        referer: KS_ORIGIN + "/",
      })
      try {
        const res = await Http.request({ url: KS_LOG_URL, method: "POST", body, headers, timeout: 8000 })
        log("设备上报完成", res.status)
      } catch (e) {
        log("设备上报失败（不重试）", ksErr(e))
      }
    } catch (e) {
      log("设备上报失败（不重试）", ksErr(e))
    } finally {
      this._reportBusy = false
    }
  }

  // ---------------- 播放 ----------------

  // 每个 H.264 档位一项，H.265 作为它的后备线路：level 和文件档位（Fhd / Hd / Sd）都相同时并入
  // （L 序号可以不同，质臻是 AvcFhdL3 + HevcFhdL4；一边的文件档位认不出时只看 level）。
  // 没有对应 H.264 的 H.265 档位：Hd / Sd 并进同档位、level 最近的 H.264 项；Fhd 和其他档位
  // 单列并加 (H.265)，单列时也排在文件档位更高的 H.264 项之下。列表按 level 从高到低。
  async qualities(room) {
    const d = room && room.data
    if (!d) throw new Error("主播当前未开播")
    const rank = (cls) => KS_CLASS_RANK[cls] || 0
    // level 缺失（0）时还要名字相同；文件档位认不出（""）时不比档位
    const same = (g, r, cls) => g.level === r.level && (g.cls === cls || !g.cls || !cls) &&
      (r.level > 0 || g.name === r.name)
    const add = (list, url) => {
      if (!list.includes(url)) list.push(url)
    }
    const groups = []
    for (const r of d.h264 || []) {
      if (!r.url) continue
      const cls = ksFileClass(r.url)
      const g = groups.find((x) => same(x, r, cls) && x.name === r.name)
      if (g) add(g.h264, r.url)
      else groups.push({ level: r.level, sortLevel: r.level, cls, name: r.name, bitrate: r.bitrate, h264: [r.url], hevc: [] })
    }
    const avc = groups.slice()
    const left = []
    for (const r of d.hevc || []) {
      if (!r.url) continue
      const cls = ksFileClass(r.url)
      const matches = avc.filter((g) => same(g, r, cls))
      const g = matches.find((x) => x.name === r.name) || matches[0]
      if (g) add(g.hevc, r.url)
      else left.push({ r, cls })
    }
    for (const { r, cls } of left) {
      const near = avc.filter((g) => KS_FOLD_CLASSES.includes(cls) && g.cls === cls)
        .sort((a, b) => Math.abs(a.level - r.level) - Math.abs(b.level - r.level) || b.level - a.level)[0]
      if (near) {
        add(near.hevc, r.url)
        continue
      }
      const own = groups.find((x) => !x.h264.length && same(x, r, cls) && x.name === r.name)
      if (own) {
        add(own.hevc, r.url)
        continue
      }
      let sortLevel = r.level
      if (rank(cls)) {
        for (const g of avc) if (rank(g.cls) > rank(cls)) sortLevel = Math.min(sortLevel, g.level - 0.5)
      }
      groups.push({ level: r.level, sortLevel, cls, name: r.name, bitrate: r.bitrate, h264: [], hevc: [r.url] })
    }
    groups.sort((a, b) => b.sortLevel - a.sortLevel || b.bitrate - a.bitrate)
    const out = groups.map((g) => ({
      name: (g.name || "默认") + (g.h264.length ? "" : " (H.265)"),
      // H.264 在前，H.265 作为后面的线路
      data: { urls: [...g.h264, ...g.hevc] },
    }))
    if (!out.length && d.hls) {
      // HLS 是房间最低的一档，按文件档位起名
      const name = { Sd: "高清", Hd: "超清" }[ksFileClass(d.hls)] || "默认"
      out.push({ name, data: { urls: [d.hls] } })
    }
    if (!out.length) throw new Error("快手没有给出播放地址（直播间可能是私密 / 受限的，或网页结构变了）")
    return out
  }

  async playUrls(room, quality) {
    const urls = (quality && quality.data && Array.isArray(quality.data.urls)) ? quality.data.urls.filter(Boolean) : []
    if (!urls.length) throw new Error("没有找到可用的播放地址")
    return { urls, headers: { referer: KS_ORIGIN + "/" } }
  }

  // iOS 系统画中画用 HLS：快手只给房间最低一档的 m3u8，与所选清晰度无关
  async avPlayerUrls(room, quality) {
    const hls = room && room.data && room.data.hls
    if (!hls) return null
    return { urls: [hls], headers: { referer: KS_ORIGIN + "/" } }
  }

  // ---------------- 表情 ----------------

  /** 房间页里的表情表存进 Storage（一天存一次） */
  async _keepEmoji(table) {
    try {
      const c = await Storage.get("emoji")
      if (c && c.at > Date.now() - KS_DAY && c.table && Object.keys(c.table).length) return
      await Storage.set("emoji", { at: Date.now(), table })
    } catch (e) { }
  }

  /** 弹幕用的表情表：Storage 里一天以内的；没有时请求 /live_api/emoji/panel；旧版 App 不显示表情，不取 */
  async _emoteTable(ctx) {
    if (!ksFeature("emotes")) return {}
    let cached = null
    try {
      cached = await Storage.get("emoji")
    } catch (e) { }
    const table = cached && cached.table && typeof cached.table === "object" ? cached.table : null
    if (table && Object.keys(table).length && cached.at > Date.now() - KS_DAY) return table
    try {
      const fresh = ksEmoteTable(await this._api("/live_api/emoji/panel", {}, KS_ORIGIN + "/", { ctx }))
      if (Object.keys(fresh).length) {
        try {
          await Storage.set("emoji", { at: Date.now(), table: fresh })
        } catch (e) { }
        return fresh
      }
    } catch (e) {
      log("快手表情获取失败", ksErr(e))
    }
    return table || {}
  }

  // ---------------- 弹幕 ----------------

  danmaku = {
    // 连接在后台进行（start 很快返回；App 限 20 秒），失败用 session.fail 报告
    start: async (room, session) => {
      const d = room && room.danmakuData
      if (!d || !d.liveStreamId) {
        session.emit([{ type: "system", text: "主播未开播，没有弹幕" }])
        return
      }
      this._danmakuRun(d, session).catch((e) => {
        log("快手弹幕出错", ksErr(e))
        if (session.alive) session.fail("快手弹幕连接失败：" + ksErr(e))
      })
    },
    stop: async (session) => { },
  }

  /** 登录着时先试 WebSocket，拿不到凭证或 WebSocket 放弃时轮询手机网页接口；游客直接轮询 */
  async _danmakuRun(d, session) {
    // 会话结束后，还在排队的请求不再发
    const ctx = Object.assign(ksCtx(), { alive: () => session.alive })
    const tableP = this._emoteTable(ctx).catch(() => ({}))
    if (await this._loggedIn()) {
      const gaveUp = ksWsGaveUp.get(d.liveStreamId)
      if (gaveUp && Date.now() - gaveUp < KS_T.wsGiveUp) {
        log("这场直播的 WebSocket 弹幕不久前放弃了，直接轮询")
      } else {
        let cred = null
        try {
          cred = await this._wsCredentials(d, !!gaveUp, ctx)
        } catch (e) {
          log("快手弹幕凭证获取失败", ksErr(e))
        }
        if (!session.alive) return
        if (cred) {
          if (await this._runSocket(d, cred, session, await tableP)) return
        } else {
          log("没有拿到快手弹幕凭证，改用轮询")
          ksWsGaveUp.set(d.liveStreamId, Date.now())
        }
      }
    }
    if (!session.alive) return
    await this._runFeed(d, session, await tableP)
  }

  /**
   * 登录后的弹幕凭证 { token, urls }：带登录取到的房间页里的；房间页是按游客取的（或要换新的）时带登录再取一次；
   * 还没有时请求 websocketinfo（带 Kww）。拿不到时为 null
   */
  async _wsCredentials(d, fresh, ctx) {
    let token = ""
    let urls = []
    if (!fresh && d.withLogin) {
      token = ksStr(d.token)
      urls = (Array.isArray(d.websocketUrls) ? d.websocketUrls : []).map(ksStr).filter(Boolean)
    }
    if ((!token || !urls.length) && (fresh || !d.withLogin)) {
      try {
        const page = await this._roomPage(d.principalId, { ctx })
        if (page.withLogin) {
          token = token || ksWsToken([page.room, page.entry])
          if (!urls.length) urls = ksWsUrls([page.room, page.entry])
        }
      } catch (e) {
        log("带登录打开直播间页面失败", ksErr(e))
      }
    }
    if (!token || !urls.length) {
      const cookies = await Http.getCookies(KS_ORIGIN + "/")
      const kww = ksKww(ksCookieValue(cookies, "kwfv1"), ksSetting("kwfv1"))
      const info = await this._api("/live_api/liveroom/websocketinfo", { liveStreamId: d.liveStreamId },
        `${KS_ORIGIN}/u/${d.principalId}`, { headers: kww ? { "Kww": kww } : {}, noCache: true, ctx })
      token = token || ksWsToken([info])
      if (!urls.length) urls = ksWsUrls([info])
    }
    return token && urls.length ? { token, urls } : null
  }

  /**
   * WebSocket 弹幕。收到进房确认时返回 true（之后断开由 App 重连）；连不上、没有进房确认、进房前服务器报错时
   * 关掉连接、记下放弃，返回 false（改用轮询）。进房确认后 wsShortLived 之内就断开、或者服务器报错时也记下放弃：
   * App 重连时这场直播改用轮询（不然确认后马上断开的连接会每 2 秒重连一次）
   */
  async _runSocket(d, cred, session, table) {
    const ident = await this._ident()
    let ws = null
    let lastErr = null
    for (const url of cred.urls.slice(0, 2)) {
      if (!session.alive) return true
      try {
        ws = await session.websocket(url, {
          headers: { "user-agent": ident.ua, "origin": KS_ORIGIN, "referer": `${KS_ORIGIN}/u/${d.principalId}` },
          timeout: KS_T.wsTimeout,
        })
        break
      } catch (e) {
        lastErr = e
      }
    }
    if (!ws) {
      if (!session.alive) return true
      log("快手弹幕服务器连接失败，改用轮询", ksErr(lastErr))
      ksWsGaveUp.set(d.liveStreamId, Date.now())
      return false
    }
    return new Promise((resolve) => {
      let settled = false
      let beat = 0
      let ackAt = 0
      const settle = (ok) => {
        if (settled) return
        settled = true
        resolve(ok)
      }
      const giveUp = (why) => {
        log("快手 WebSocket 弹幕放弃，改用轮询：" + why)
        ksWsGaveUp.set(d.liveStreamId, Date.now())
        if (beat) session.clearInterval(beat)
        try {
          ws.close(1000, "")
        } catch (e) { }
        settle(false)
      }
      ws.onMessage = async (data) => {
        if (!ksIsBytes(data)) return
        const r = await this._onSocket(data, session, table)
        if (r === "ack") {
          if (!settled) ackAt = Date.now()
          settle(true)
        } else if (r && r.error) {
          if (!settled) {
            giveUp("进房前服务器报错 " + r.error)
          } else {
            ksWsGaveUp.set(d.liveStreamId, Date.now())
            session.fail("快手弹幕服务器报错 " + r.error)
          }
        }
      }
      ws.onClose = (code, reason) => {
        log("快手弹幕连接断开", code, reason || "")
        if (!settled) {
          ksWsGaveUp.set(d.liveStreamId, Date.now())
          if (beat) session.clearInterval(beat)
          settle(false)
        } else if (ackAt && Date.now() - ackAt < KS_T.wsShortLived) {
          log("快手 WebSocket 弹幕进房后很快断开，这场直播改用轮询")
          ksWsGaveUp.set(d.liveStreamId, Date.now())
        }
      }
      ws.send(ksEnterRoom(cred.token, d.liveStreamId, ksPageId()))
      // 网页在进房确认后按 heartbeatIntervalMs（实际为 20 秒）发心跳，这里直接用 20 秒
      beat = session.setInterval(() => {
        const w = new Proto.Writer()
        w.varint(1, Date.now())
        ws.send(ksSocketMessage(1, w.finish()))
      }, KS_T.heartbeat)
      session.setTimeout(() => {
        if (!settled) giveUp("没有收到进房确认")
      }, KS_T.ackTimeout)
    })
  }

  /** 处理一个 WebSocket 包：进房确认返回 "ack"，服务器报错（直播结束除外）返回 { error } */
  async _onSocket(data, session, table) {
    let msg
    try {
      msg = Proto.decode(data)
    } catch (e) {
      return
    }
    const type = Proto.num(ksField(msg, 1))
    const compression = Proto.num(ksField(msg, 2))
    let payload = ksField(msg, 3)
    if (!ksIsBytes(payload)) payload = new Uint8Array(0)
    try {
      if (compression === 2 && payload.length) payload = await Zip.gunzip(payload)
      else if (compression === 3 && payload.length) {
        const key = CryptoJS.enc.Utf8.parse(KS_AES_KEY)
        const iv = CryptoJS.enc.Utf8.parse(KS_AES_IV)
        const plain = CryptoJS.AES.decrypt({ ciphertext: Bytes.toWordArray(payload) }, key, {
          iv, mode: CryptoJS.mode.CBC, padding: CryptoJS.pad.Pkcs7,
        })
        payload = Bytes.fromWordArray(plain)
      }
    } catch (e) {
      log("快手弹幕包解压失败", String(e))
      return
    }
    let p
    try {
      p = Proto.decode(payload)
    } catch (e) {
      return
    }
    if (type === 300) {           // SC_ENTER_ROOM_ACK
      session.ready()
      return "ack"
    } else if (type === 310) {    // SC_FEED_PUSH
      const out = []
      const watching = ksText(p, 1)
      if (watching) out.push({ type: "online", online: ksCount(watching) })
      for (const raw of p[5] || []) {         // commentFeeds
        const c = Proto.decode(raw)
        if (Proto.num(ksField(c, 7)) === 2) continue   // FEED_HIDDEN
        const text = ksText(c, 3)
        if (!text) continue
        const user = ksField(c, 2) ? Proto.decode(ksField(c, 2)) : {}
        const m = ksChat(ksText(user, 2), text, ksText(user, 1), ksText(user, 3), table)
        const color = ksColor(ksText(c, 6))
        if (color !== undefined && color !== 0xffffff) m.color = color
        out.push(m)
      }
      for (const raw of p[7] || []) {         // comboCommentFeed（刷屏合并）
        const c = Proto.decode(raw)
        const text = ksText(c, 2)
        if (!text) continue
        const count = Proto.num(ksField(c, 3))
        const m = ksChat("", count > 1 ? `${text} ×${count}` : text, "", "", table)
        m.user = ""
        out.push(m)
      }
      for (const raw of p[11] || []) {        // systemNoticeFeeds
        const c = Proto.decode(raw)
        const text = ksText(c, 4)
        if (text) out.push({ type: "system", text })
      }
      if (out.length) session.emit(out)
    } else if (type === 340) {    // SC_LIVE_WATCHING_LIST
      const watching = ksText(p, 2)
      if (watching) session.emit([{ type: "online", online: ksCount(watching) }])
    } else if (type === 103) {    // SC_ERROR
      const code = Proto.num(ksField(p, 1))
      const text = ksText(p, 2)
      if (code === 601) {
        session.emit([{ type: "system", text: "直播已结束" }])
        session.fail("直播已结束")
        return
      }
      return { error: `${code}${text ? "：" + text : ""}` }
    }
  }

  /** 第一次请求最多试 3 次；之后按 pullCycleSeconds 一次一个，连续失败退避，连续第 9 次失败时报告断开 */
  async _runFeed(d, session, table) {
    const id = d.liveStreamId
    const st = { cursor: "", failures: 0, seen: ksSeenStore(id) }
    const apply = (r) => {
      if (r.cursor) st.cursor = r.cursor
      // 去重记录从最后一次轮询算起保留 seenTtl
      st.seen.at = Date.now()
      const out = []
      if (r.online !== null) out.push({ type: "online", online: r.online })
      for (const c of r.comments) {
        if (ksSeenAdd(st.seen, c.key)) out.push(ksChat(c.user, c.text, c.userId, c.face, table))
      }
      session.ready()
      if (out.length) session.emit(out)
    }
    let first = null
    let last = null
    for (let i = 0; i <= KS_FEED_FIRST_RETRY.length; i++) {
      if (i > 0) await ksSleep(KS_FEED_FIRST_RETRY[i - 1] * KS_T.second)
      if (!session.alive) return
      try {
        first = await this._feedOnce(id, st.cursor)
        break
      } catch (e) {
        last = e
        log("快手弹幕轮询失败", ksErr(e))
      }
    }
    if (!session.alive) return
    if (!first) {
      session.fail("快手弹幕获取失败：" + ksErr(last))
      return
    }
    apply(first)
    const next = (ms) => session.setTimeout(tick, ms)
    const tick = async () => {
      if (!session.alive) return
      let r
      try {
        r = await this._feedOnce(id, st.cursor)
      } catch (e) {
        if (!session.alive) return
        st.failures++
        log(`快手弹幕轮询连续失败 ${st.failures} 次`, ksErr(e))
        if (st.failures > KS_FEED_MAX_FAILURES) {
          session.fail("快手弹幕连续获取失败：" + ksErr(e))
          return
        }
        next(ksFeedBackoff(st.failures) * KS_T.second)
        return
      }
      if (!session.alive) return
      st.failures = 0
      apply(r)
      next(r.cycle * KS_T.second)
    }
    next(first.cycle * KS_T.second)
  }

  /**
   * 一次轮询：先用上一次答复的主机，读不出来（网络、非 2xx、不是 JSON）时换另一个；被拒绝（result 不是 1）时不换。
   * 答复了的主机下次先用（第一个主机一直不通时，不会每次都先白试它）
   */
  async _feedOnce(liveStreamId, cursor) {
    const query = { liveStreamId }
    if (cursor) query.cursor = cursor
    let last = null
    const first = ksFeedHost % KS_FEED_HOSTS.length
    const order = [first, ...KS_FEED_HOSTS.map((_, i) => i).filter((i) => i !== first)]
    for (const index of order) {
      const host = KS_FEED_HOSTS[index]
      let res
      try {
        res = await Http.request({
          url: host + "/wap/live/feed",
          query,
          headers: {
            "user-agent": KS_FEED_UA,
            "accept": "application/json, text/plain, */*",
            "referer": KS_FEED_REFERER,
          },
          responseType: "text",
          timeout: KS_T.feedTimeout,
        })
      } catch (e) {
        last = new Error("连接快手弹幕接口失败：" + ksErr(e))
        continue
      }
      if (res.status < 200 || res.status >= 300) {
        last = new Error(`快手弹幕接口出错（HTTP ${res.status}）`)
        continue
      }
      try {
        const r = ksParseFeed(res.body)
        ksFeedHost = index
        return r
      } catch (e) {
        if (e.ksRefused) throw e
        last = e
      }
    }
    throw last || new Error("快手弹幕接口没有返回内容")
  }
}
