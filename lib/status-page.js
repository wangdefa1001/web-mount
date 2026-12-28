/**
 * 内置状态页：鉴权、登录、配置读写接口、页面渲染。
 *
 * 与业务无关，只依赖 lib/status.js 的运行数据与 lib/config.js 的读写函数。
 * 需要重载路由时通过构造参数注入回调，避免这里反向 import 插件主类（会形成循环依赖）。
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { state, collectStatus, resetStats } from './status.js'
import { readEditorData, saveFromEditor } from './config.js'

export const STATUS_PATH = '/__web-mount__'

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// 定长比较，避免按字符逐位比较泄露信息。
// 两侧先各自 sha256 再比：长度不同时也走完整条 timingSafeEqual，连长度本身都不泄露。
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest()
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest()
  return crypto.timingSafeEqual(ha, hb)
}

/* 登录失败限流表（state.loginFails）的清理策略。
 * 公网暴露时状态页会被各种扫描器刷，记录只增不减会一直吃内存，
 * 所以每次登录顺手清掉过期记录，并给个条数上限。 */
const LOGIN_FAIL_TTL = 30 * 60 * 1000 // 多久没再失败就忘掉这个 IP
const LOGIN_FAIL_LOCK = 60 * 1000 // 连错 5 次锁多久（与原逻辑一致）
const LOGIN_FAIL_MAX = 1000 // 最多记多少个 IP

// 状态页自身的路径判断（含子路径），供中间件第一道分流使用
export function isStatusPath(pathname) {
  return pathname === STATUS_PATH || pathname === STATUS_PATH + '/' || pathname.startsWith(STATUS_PATH + '/')
}

export class StatusPage {
  /**
   * @param {object} opts
   * @param {string} opts.pluginDir 插件目录（读 guoba/dashboard.*）
   * @param {() => void} opts.reload 重载配置（保存后立刻生效）
   */
  constructor({ pluginDir, reload }) {
    this.pluginDir = pluginDir
    this.reload = reload
  }

  authCookieValue(token) {
    return crypto
      .createHash('sha256')
      .update('web-mount::' + token)
      .digest('hex')
  }

  /* 这一跳是不是 HTTPS。直连 TLS 看 socket.encrypted；前面挂了 nginx/frp/CF
   * 这类终止 TLS 的组件时看 x-forwarded-proto。 */
  isHttps(req) {
    if (req.socket && req.socket.encrypted) return true
    const proto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase()
    return proto === 'https'
  }

  /* wm_auth Cookie 的统一拼装：HTTPS 下补 Secure，避免明文链路里被顺走。
   * HttpOnly 与 SameSite=Lax 一直有，这里别丢。 */
  authCookie(req, value, maxAgeSec) {
    const parts = [`wm_auth=${value}`, 'Path=/', `Max-Age=${maxAgeSec}`, 'HttpOnly', 'SameSite=Lax']
    if (this.isHttps(req)) parts.push('Secure')
    return parts.join('; ')
  }

  checkAuth(req) {
    const token = state.settings.statusToken
    if (!token) return true
    const cookie = req.headers.cookie || ''
    const m = cookie.match(/(?:^|;\s*)wm_auth=([^;]+)/)
    // 与登录口令比对一样走定长比较：=== 会在第一个不同字符处提前退出
    if (m && safeEqual(m[1], this.authCookieValue(token))) return true
    const h = req.headers['x-wm-token']
    if (typeof h === 'string' && h && safeEqual(h, token)) return true
    return false
  }

  sendJson(res, code, obj, extra) {
    const body = JSON.stringify(obj, null, 2)
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    }
    if (extra) Object.assign(headers, extra)
    res.writeHead(code, headers)
    res.end(body)
  }

  // 读取表单 body。
  // 注意：不能只靠 req._body 判断 —— 部分 Yunzai/express 版本只把解析结果放进 req.body，
  // 并不设置 _body，此时若按「未解析」去读流，流早已读完，会拿到空字符串（表现为“口令不正确”）。
  // 策略：req.body 有实际内容就用它，否则再尝试读流。
  readFormBody(req) {
    return new Promise(resolve => {
      const body = req.body
      if (body != null) {
        if (typeof body === 'string') {
          if (body) return resolve(body)
        } else if (Buffer.isBuffer(body)) {
          if (body.length) return resolve(body.toString('utf8'))
        } else if (typeof body === 'object') {
          const keys = Object.keys(body)
          if (keys.length) {
            const p = new URLSearchParams()
            for (const k of keys) p.set(k, String(body[k]))
            return resolve(p.toString())
          }
        }
      }
      if (req.readableEnded) return resolve('')
      const chunks = []
      let size = 0
      req.on('data', c => {
        size += c.length
        if (size <= 65536) chunks.push(c)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => resolve(''))
    })
  }

  // 读取 JSON 请求体（配置区保存用）
  readJsonBody(req) {
    return new Promise(resolve => {
      const body = req.body
      if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return resolve(body)
      if (typeof body === 'string' && body) {
        try {
          return resolve(JSON.parse(body))
        } catch {
          return resolve(null)
        }
      }
      if (req.readableEnded) return resolve(null)
      const chunks = []
      let size = 0
      req.on('data', c => {
        size += c.length
        if (size <= 1048576) chunks.push(c)
      })
      req.on('end', () => {
        try {
          const txt = Buffer.concat(chunks).toString('utf8')
          resolve(txt ? JSON.parse(txt) : null)
        } catch {
          resolve(null)
        }
      })
      req.on('error', () => resolve(null))
    })
  }

  async handle(req, res, url, pathname) {
    const cfg = state.settings
    const sub = pathname.slice(STATUS_PATH.length).replace(/\/+$/, '')
    const authed = this.checkAuth(req)

    if (sub === '/logout') {
      res.writeHead(302, {
        'set-cookie': this.authCookie(req, '', 0),
        location: STATUS_PATH,
      })
      return res.end()
    }

    if (!authed) {
      if (sub === '/reload' || sub === '/reset' || sub === '/config')
        return this.sendJson(res, 401, { ok: false, message: '未授权' })
      if (/[?&]format=json\b/.test(url)) return this.sendJson(res, 401, { ok: false, message: '未授权' })
      if (req.method === 'POST' && sub === '') return this.handleLogin(req, res)
      return this.renderLogin(res, '')
    }

    /* /reload 与 /reset 会改状态。只认 POST —— 浏览器的跨站顶层导航（点击链接、
     * 表单 GET）会带上 SameSite=Lax 的 Cookie，放任 GET 就等于给 CSRF 留门。 */
    if (sub === '/reload' || sub === '/reset') {
      if ((req.method || 'GET').toUpperCase() !== 'POST') {
        return this.sendJson(res, 405, { ok: false, message: '只支持 POST' }, { allow: 'POST' })
      }
    }

    if (sub === '/reload') {
      try {
        this.reload()
        return this.sendJson(res, 200, {
          ok: true,
          message: `已重载，生效 ${state.routes.length} 条`,
          routes: state.routes.length,
        })
      } catch (e) {
        return this.sendJson(res, 500, { ok: false, message: e.message })
      }
    }

    if (sub === '/reset') {
      resetStats()
      return this.sendJson(res, 200, { ok: true, message: '统计已清空' })
    }

    /* 直连后端做一次请求，把原始结果原样回显。
     *
     * 用途：面板「页面能开但没数据 / 日志空白」时，卡在「到底是后端没给，
     * 还是中间某一层把结果弄丢了」。这个接口绕过浏览器与转发链路，
     * 直接问后端要一次，所见即后端真实返回。
     *
     * 参数：?path=/api/xxx&port=6099（port 省略则取匹配该 path 的路由）
     * 限制：只允许 GET；只允许打本机路由表里登记过的端口，不能当开放代理用。
     */
    if (sub === '/probe') {
      if (!cfg.statusToken) {
        return this.sendJson(res, 403, {
          ok: false,
          message: '未设置访问口令时禁止探测（否则等于对外提供任意请求代理）',
        })
      }
      return this.handleProbe(req, res, url)
    }

    // 配置区：读 / 写 config.json
    if (sub === '/config') {
      if (!cfg.configEditor) {
        return this.sendJson(res, 403, { ok: false, message: '配置编辑已在设置中关闭' })
      }
      if (req.method === 'GET') {
        return this.sendJson(res, 200, { ok: true, result: readEditorData(this.pluginDir, logger) })
      }
      if (req.method === 'POST') {
        // 未设口令时状态页本身就是公开的，不能让任何人改配置
        if (!cfg.statusToken) {
          return this.sendJson(res, 403, {
            ok: false,
            message: '未设置访问口令，配置功能已禁用。请先在锅巴面板设置口令，或在面板内直接编辑。',
          })
        }
        const body = await this.readJsonBody(req)
        if (!body) return this.sendJson(res, 400, { ok: false, message: '请求体不是合法 JSON' })
        try {
          saveFromEditor(this.pluginDir, body, logger)
          this.reload()
          return this.sendJson(res, 200, { ok: true, message: `已保存并生效，共 ${state.routes.length} 条路由` })
        } catch (e) {
          return this.sendJson(res, 500, { ok: false, message: '保存失败：' + e.message })
        }
      }
      return this.sendJson(res, 405, { ok: false, message: '不支持的请求方法' }, { allow: 'GET, POST' })
    }

    if (sub) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end('Not Found')
    }

    const data = await collectStatus()
    if (/[?&]format=json\b/.test(url)) return this.sendJson(res, 200, data)
    return this.renderStatusPage(res, data)
  }

  /* 直连后端探测：把「后端到底回了什么」原样摊开给用户看。
   * 只在设置了 statusToken 且已登录时可用，避免被当成开放代理。
   */
  async handleProbe(req, res, url) {
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      return this.sendJson(res, 405, { ok: false, message: '只支持 GET 探测' })
    }
    const q = new URLSearchParams((url.split('?')[1] || '').replace(/format=json&?/, ''))
    const probePath = q.get('path') || '/'
    if (!probePath.startsWith('/')) {
      return this.sendJson(res, 400, { ok: false, message: 'path 必须以 / 开头' })
    }

    // 目标端口：显式指定，或从路由表里找一条能匹配该 path 的
    let host = q.get('host') || ''
    let port = Number(q.get('port') || 0)
    const allowed = new Set(
      state.allRoutes.filter(r => r.enable && r.port).map(r => `${r.host || '127.0.0.1'}:${r.port}`),
    )
    if (!port) {
      const hit = state.routes.find(r => probePath.startsWith(r.matchPath === '/' ? '/' : r.matchPath))
      if (hit) {
        host = hit.host
        port = hit.port
      }
    }
    if (!port) return this.sendJson(res, 400, { ok: false, message: '无法确定目标端口，请显式传 port' })
    if (!host) host = '127.0.0.1'
    if (!allowed.has(`${host}:${port}`)) {
      return this.sendJson(res, 400, {
        ok: false,
        message: `端口 ${host}:${port} 不在已启用的路由里，拒绝探测`,
        allowed: [...allowed],
      })
    }

    /* 流式探测（?ms=4000）：
     * 实时日志 / 系统状态这类接口是 SSE，只在有新事件时才吐字节，正常情况下
     * 永远不会有 end。普通探测会一直等到超时然后报「timeout」——看着像后端坏了，
     * 其实一切正常。带 ms 参数时改成「观察一个时间窗」：记下首字节延迟、
     * 收到多少帧，然后主动断开。
     */
    const watchMs = Math.min(Math.max(Number(q.get('ms') || 0), 0), 30000)
    const timeout = watchMs ? watchMs + 5000 : Math.min(Number(state.settings.proxyTimeout) || 30000, 15000)
    const started = Date.now()
    let firstByteMs = 0
    let size = 0
    let frames = 0
    const chunks = []
    const result = await new Promise(resolve => {
      let settled = false
      let timer = null
      let r = null
      const finish = extra => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try {
          r.destroy()
        } catch {
          /* ignore */
        }
        resolve({
          status: extra && extra.status,
          headers: extra && extra.headers,
          firstByteMs,
          ms: Date.now() - started,
          size,
          frames,
          truncated: size > 64 * 1024,
          body: Buffer.concat(chunks).toString('utf8'),
          ...extra,
        })
      }
      r = http.request(
        {
          host,
          port,
          path: probePath,
          method: 'GET',
          headers: {
            accept: watchMs ? 'text/event-stream' : '*/*',
            'accept-encoding': 'identity',
          },
        },
        pRes => {
          const base = { ok: true, status: pRes.statusCode, headers: pRes.headers }
          if (!watchMs) {
            pRes.on('data', c => {
              if (!firstByteMs) firstByteMs = Date.now() - started
              size += c.length
              if (size <= 64 * 1024) chunks.push(c)
            })
            pRes.on('end', () => finish(base))
            pRes.on('error', e => finish({ ok: false, message: '读取响应时出错: ' + e.message, ...base }))
            return
          }
          // 流式：收到第一个字节后再观察 watchMs 毫秒，然后收工
          timer = setTimeout(() => finish({ ...base, streamed: true }), watchMs + 4000)
          pRes.on('data', c => {
            if (!firstByteMs) {
              firstByteMs = Date.now() - started
              if (timer) clearTimeout(timer)
              timer = setTimeout(() => finish({ ...base, streamed: true }), watchMs)
            }
            size += c.length
            frames += (c.toString('utf8').match(/^data:/gm) || []).length
            if (size <= 64 * 1024) chunks.push(c)
          })
          pRes.on('end', () => finish({ ...base, streamed: false }))
          pRes.on('error', e => finish({ ok: false, message: '读取响应时出错: ' + e.message, ...base }))
        },
      )
      timer = setTimeout(() => finish({ ok: false, message: `timeout after ${timeout}ms` }), timeout)
      r.setTimeout(timeout, () => r.destroy(new Error(`timeout after ${timeout}ms`)))
      r.on('error', e => finish({ ok: false, message: e.message, code: e.code }))
      r.end()
    })

    return this.sendJson(res, 200, { ok: true, target: `${host}:${port}${probePath}`, result })
  }

  /* 顺手清理限流表：过期的（锁定期已过、且一段时间没再失败）直接丢，
   * 超过上限时按插入顺序淘汰最旧的。不做定时器 —— 只有登录时才会碰这张表，
   * 在这里清就够了，也不用担心 unref 之类的生命周期问题。 */
  sweepLoginFails(now) {
    const map = state.loginFails
    for (const [ip, rec] of map) {
      if (rec.until > now) continue // 还在锁定期，留着
      if (now - (rec.at || 0) < LOGIN_FAIL_TTL) continue // 最近还有失败，留着计数
      map.delete(ip)
    }
    while (map.size > LOGIN_FAIL_MAX) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  async handleLogin(req, res) {
    const ip = req.socket?.remoteAddress || 'unknown'
    const now = Date.now()
    this.sweepLoginFails(now)
    const rec = state.loginFails.get(ip) || { n: 0, until: 0, at: 0 }

    if (rec.until > now) {
      return this.renderLogin(res, `尝试次数过多，请 ${Math.ceil((rec.until - now) / 1000)} 秒后重试`, 429)
    }

    const raw = await this.readFormBody(req)
    let token = ''
    try {
      token = new URLSearchParams(raw).get('token') || ''
    } catch {
      /* ignore */
    }

    const expected = state.settings.statusToken

    if (state.settings.debug) {
      logger.mark(
        `[web-mount] 状态页登录：body ${raw.length} 字节，取到 ${token.length} 字符，`
          + `期望 ${expected.length} 字符，${token && safeEqual(token, expected) ? '匹配' : '不匹配'}`,
      )
    }

    if (token && safeEqual(token, expected)) {
      state.loginFails.delete(ip)
      res.writeHead(302, {
        'set-cookie': this.authCookie(req, this.authCookieValue(expected), 604800),
        location: STATUS_PATH,
      })
      return res.end()
    }

    // 没取到 token：多半是请求体没读到（不是口令错），单独提示，且不计入失败次数
    if (!token) {
      return this.renderLogin(res, '没有收到口令，请重新输入', 400)
    }

    rec.n++
    rec.at = now
    if (rec.n >= 5) {
      rec.until = now + LOGIN_FAIL_LOCK
      rec.n = 0
    }
    state.loginFails.set(ip, rec)
    return this.renderLogin(res, '口令不正确，请重试', 401)
  }

  /* ---- 登录页 ---- */
  renderLogin(res, error, code) {
    const html = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>web-mount · 验证</title>
<style>
  :root{
    --bg:#f5f7fa; --card:#ffffff; --fg:#111827; --muted:#6b7280; --line:#e5e7eb;
    --accent:#3b82f6; --accent2:#8b5cf6; --bad:#ef4444;
    --shadow:0 10px 40px -12px rgba(17,24,39,.18);
  }
  @media (prefers-color-scheme: dark){
    :root{--bg:#0b0e14; --card:#141922; --fg:#e6edf3; --muted:#94a3b8; --line:#232b38;
          --accent:#60a5fa; --accent2:#a78bfa; --bad:#f87171;
          --shadow:0 10px 40px -12px rgba(0,0,0,.7);}
  }
  *{box-sizing:border-box}
  html,body{height:100%}
  body{
    margin:0;display:grid;place-items:center;padding:24px;
    background:var(--bg);color:var(--fg);
    font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    background-image:radial-gradient(900px 400px at 50% -10%, color-mix(in srgb, var(--accent) 14%, transparent), transparent 70%);
  }
  .box{
    width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);
    border-radius:18px;padding:32px 28px;box-shadow:var(--shadow);
  }
  .logo{
    width:46px;height:46px;border-radius:14px;display:grid;place-items:center;
    background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;
    font-size:22px;margin-bottom:18px;box-shadow:0 6px 18px -6px var(--accent);
  }
  h1{margin:0 0 6px;font-size:19px;letter-spacing:.2px}
  p.sub{margin:0 0 22px;color:var(--muted);font-size:13px}
  label{display:block;font-size:12.5px;color:var(--muted);margin-bottom:7px;font-weight:600}
  input[type=password],input[type=text]{
    width:100%;padding:11px 13px;border-radius:10px;border:1px solid var(--line);
    background:color-mix(in srgb, var(--bg) 55%, var(--card));color:var(--fg);
    font-size:15px;outline:none;transition:.18s;letter-spacing:.3px;
  }
  input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb, var(--accent) 22%, transparent)}
  button{
    width:100%;margin-top:16px;padding:12px;border:0;border-radius:10px;cursor:pointer;
    background:linear-gradient(135deg,var(--accent),var(--accent2));color:#fff;
    font-size:15px;font-weight:600;letter-spacing:.3px;transition:.18s;
  }
  button:hover{filter:brightness(1.06)}
  button:active{transform:translateY(1px)}
  .err{
    margin-top:14px;padding:9px 12px;border-radius:9px;font-size:13px;
    background:color-mix(in srgb, var(--bad) 12%, transparent);
    color:var(--bad);border:1px solid color-mix(in srgb, var(--bad) 30%, transparent);
  }
  .foot{margin-top:18px;text-align:center;color:var(--muted);font-size:12px}
</style></head>
<body>
<form class="box" method="POST" action="${STATUS_PATH}">
  <div class="logo">◈</div>
  <h1>web-mount 状态面板</h1>
  <p class="sub">该面板已设置访问口令，请输入后继续</p>
  <label for="token">访问口令</label>
  <input id="token" name="token" type="password" placeholder="请输入口令" autocomplete="current-password" autofocus required>
  <button type="submit">进入面板</button>
  ${error ? `<div class="err">${esc(error)}</div>` : ''}
  <div class="foot">口令可在锅巴面板 → 端口挂载 → 「状态页口令」里修改</div>
</form>
</body></html>`

    res.writeHead(code || 200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(html)
  }

  /* ---- 仪表盘 ---- */
  // 状态页与锅巴扩展页面共用 guoba/ 下的 html/css/js，避免维护两套界面。
  // 独立页把 css/js 内联进来（自包含），锅巴页则由锅巴的静态资源服务提供。
  renderStatusPage(res, data) {
    try {
      const guobaDir = path.join(this.pluginDir, 'guoba')
      let html = fs.readFileSync(path.join(guobaDir, 'dashboard.html'), 'utf8')
      const css = fs.readFileSync(path.join(guobaDir, 'dashboard.css'), 'utf8')
      const js = fs.readFileSync(path.join(guobaDir, 'dashboard.js'), 'utf8')

      const payload = JSON.stringify(data)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')

      html = html
        .replace('<link rel="stylesheet" href="dashboard.css">', '<style>\n' + css + '\n</style>')
        .replace(
          '<script src="dashboard.js"></script>',
          '<script>window.__WM__='
            + payload
            + ';window.__WM_PATH__='
            + JSON.stringify(STATUS_PATH)
            + ';</script>\n<script>\n'
            + js
            + '\n</script>',
        )

      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(html)
    } catch (e) {
      logger.error('[web-mount] 渲染状态页失败: ' + e.message)
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      return res.end('状态页资源缺失（guoba/dashboard.html|css|js），请确认插件文件完整')
    }
  }
}
