#!/usr/bin/env node
/**
 * dsh 远程访问反代 —— 让手机（或任何外部设备）访问本机 dsh。
 *
 * 为什么需要这一层：
 *   1. dsh 只绑 127.0.0.1，局域网/隧道都够不着。
 *   2. `/api` 前面有一道 browser-trust fence：Host 必须是 loopback（或在
 *      trustedHosts 白名单里），且 `Origin.host === Host`。所以就算把端口
 *      暴露出去，手机能拿到 HTML，但所有接口 403。
 *   3. 首页和 /api 都要 cookie，而 cookie 的名字与签名都绑定在 authority 上
 *      （`dsh-auth-<sha256(authority)>`），隧道域名天然对不上。
 *
 * 做法：在本地起一层反代，把 Host / Origin / Referer 改写回 loopback 再转给
 * dsh —— dsh 侧零改动，也不去动 profile 配置（把带 bash 的 agent 绑到
 * 0.0.0.0 等于把整台机器交出去）。
 *
 * 用法：
 *   node shell/scripts/dsh-remote-proxy.mjs                          # 127.0.0.1:8080，配 SSH 隧道用
 *   node shell/scripts/dsh-remote-proxy.mjs --listen 0.0.0.0 --auth me:pass
 *   node shell/scripts/dsh-remote-proxy.mjs --listen 0.0.0.0 --insecure   # 不给密码（危险）
 *
 * 启动后手机直接打开打印出来的地址即可 —— token 由代理自己完成交换，
 * 不用手抄那串 boot-url。
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** 取 `--name value` / `--name`（布尔）形式的参数。 */
function opt(name, dflt = null) {
  const i = process.argv.indexOf(`--${name}`)
  if (i < 0) return dflt
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}
const flag = (name) => process.argv.includes(`--${name}`)

const bootFile = String(opt('boot-url', path.join(repoRoot, '.dsh-dev/shell-home/boot-url.txt')))
const listenHost = String(opt('listen', '127.0.0.1'))
const listenPort = Number(opt('port', 8080))
const authRaw = opt('auth', process.env.DSH_PROXY_AUTH ?? null)
const cssFile = opt('inject-css', null)
const autoLogin = !flag('no-auto-login')
const insecure = flag('insecure')

if (authRaw !== null && typeof authRaw !== 'string') {
  console.error('[proxy] --auth 需要一个参数，形如 --auth 用户名:密码')
  process.exit(2)
}
const auth = typeof authRaw === 'string' ? `Basic ${Buffer.from(authRaw).toString('base64')}` : null
const publicListen = listenHost === '0.0.0.0' || listenHost === '::'

// 绑到局域网又不设密码 = 同网段任何人都能拿这台机器的 shell。默认拒绝启动。
if (publicListen && auth === null && !insecure) {
  console.error('[proxy] 拒绝启动：--listen 0.0.0.0 会让同网段任何人操作这台机器（含 bash / 文件读写）。')
  console.error('[proxy]   请加 --auth 用户名:密码；确定不要密码就加 --insecure。')
  process.exit(2)
}

const injectCss = typeof cssFile === 'string' ? fs.readFileSync(String(cssFile), 'utf8') : null

/**
 * 读 boot-url.txt 拿当前 dsh 的 host/port 和启动 token。
 * dsh 每次启动都会重写它（端口固定优先 39115，被占则随机），所以每个请求
 * 都重读一次 —— 文件很小，比「壳重启后代理还指着旧端口」便宜得多。
 */
function readTarget() {
  const raw = fs.readFileSync(bootFile, 'utf8').trim()
  const m = /^http:\/\/([^:/]+):(\d+)\/\?token=(.+)$/.exec(raw)
  if (!m) throw new Error(`看不懂的 boot-url：${raw}`)
  return { host: m[1], port: Number(m[2]), token: m[3] }
}

let target = readTarget()

/** 发给 dsh 之前把头改回 loopback —— fence 只认这个。 */
function upstreamHeaders(req, t) {
  const h = { ...req.headers }
  h.host = `${t.host}:${t.port}`
  // 经隧道/局域网访问时 Origin 是外部域名，与改写后的 Host 不一致会被判 403。
  if (h.origin !== undefined) h.origin = `http://${t.host}:${t.port}`
  if (h.referer !== undefined) {
    try {
      const u = new URL(h.referer)
      h.referer = `http://${t.host}:${t.port}${u.pathname}${u.search}`
    } catch {
      delete h.referer
    }
  }
  // 别把外部世界的转发链带进 dsh（它对这几个头没有依赖）
  for (const k of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']) delete h[k]
  // 注入样式时 body 会被重新拼装，压缩过就拼不了，索性要明文
  if (injectCss !== null && typeof h.accept === 'string' && h.accept.includes('text/html')) {
    delete h['accept-encoding']
  }
  return h
}

/** 请求里已经带了 dsh 的会话 cookie 吗（名字是哈希，只能按前缀认）。 */
function hasSessionCookie(req) {
  const raw = req.headers.cookie
  return typeof raw === 'string' && raw.includes('dsh-auth-')
}

/**
 * 自动登录：给首页补上 `?token=`，dsh 就会自己下发 cookie 并 303 到干净地址。
 * 只在这一条路径上做，且仅在浏览器还没有会话 cookie 时补 —— 否则每次加载
 * 都会 303 一次，浏览器跟两跳才拿到页面。
 */
function withToken(rawUrl, req, t) {
  if (!autoLogin || req.method !== 'GET') return rawUrl
  const url = new URL(rawUrl, 'http://dsh.invalid')
  if (url.pathname !== '/' || url.searchParams.has('token') || hasSessionCookie(req)) return rawUrl
  url.searchParams.set('token', t.token)
  return `${url.pathname}?${url.searchParams.toString()}`
}

/** 把样式塞进 </head>（注入失败就原样返回，不破坏页面）。 */
function injectHtml(html) {
  if (injectCss === null) return html
  const tag = `<style data-dsh-proxy>${injectCss}</style>`
  const at = html.lastIndexOf('</head>')
  return at === -1 ? tag + html : html.slice(0, at) + tag + html.slice(at)
}

/** 带 token 的首页地址：dsh 收到就下发 cookie 并 303 到干净地址。 */
function loginUrl(t) {
  return `/?token=${encodeURIComponent(t.token)}`
}

const server = http.createServer((req, res) => {
  if (auth !== null && req.headers.authorization !== auth) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="dsh", charset="UTF-8"' })
    res.end('需要登录')
    return
  }

  // 每个请求都跟一次 dsh 地址：壳重启换端口后这里能自己接上
  try {
    const next = readTarget()
    if (next.port !== target.port || next.host !== target.host) {
      console.log(`[proxy] dsh 地址变化：${target.host}:${target.port} → ${next.host}:${next.port}`)
    }
    target = next
  } catch { /* 文件正在被重写，沿用旧值 */ }

  const t = target
  const wantHtml = (req.headers.accept ?? '').includes('text/html')
  const rewrite = withToken(req.url ?? '/', req, t)

  const attempt = (upUrl, allowRetry) => {
    const up = http.request(
      {
        host: t.host,
        port: t.port,
        path: upUrl,
        method: req.method,
        headers: upstreamHeaders(req, t),
      },
      upRes => {
        // cookie 过期/失效时 dsh 给 401；带 token 再要一次，手机会话自愈
        // （带了个坏 cookie 时 withToken 不会补 token，401 正好在这里兜住；只重试一次，不会打转）
        if (allowRetry && autoLogin && upRes.statusCode === 401 && wantHtml) {
          upRes.resume()
          attempt(loginUrl(t), false)
          return
        }

        const headers = { ...upRes.headers }
        // hop-by-hop 头交给 Node 自己管，原样抄会被拒
        delete headers['transfer-encoding']
        delete headers.connection
        delete headers['keep-alive']

        const isHtml = (headers['content-type'] ?? '').includes('text/html')
        if (injectCss !== null && isHtml && req.method !== 'HEAD') {
          const chunks = []
          upRes.on('data', c => chunks.push(c))
          upRes.on('end', () => {
            const body = Buffer.from(injectHtml(Buffer.concat(chunks).toString('utf8')), 'utf8')
            delete headers['content-length']
            headers['content-length'] = String(body.byteLength)
            res.writeHead(upRes.statusCode ?? 502, headers)
            res.end(body)
          })
          return
        }

        res.writeHead(upRes.statusCode ?? 502, headers)
        upRes.pipe(res)
      },
    )
    up.on('error', err => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`dsh 不可达（${t.host}:${t.port}）：${err.message}\n`)
      } else {
        res.end()
      }
    })
    req.pipe(up)
  }

  attempt(rewrite, true)
})

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[proxy] 端口 ${listenPort} 已被占用。换一个：--port ${listenPort + 1}`)
  } else {
    console.error(`[proxy] 启动失败：${err.message}`)
  }
  process.exit(1)
})

server.listen(listenPort, listenHost, () => {
  const urls = []
  if (publicListen) {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const it of list ?? []) {
        if (it.family === 'IPv4' && !it.internal) urls.push(`http://${it.address}:${listenPort}/`)
      }
    }
  } else {
    urls.push(`http://${listenHost}:${listenPort}/`)
  }
  console.log(`[proxy] 监听 ${listenHost}:${listenPort} → dsh ${target.host}:${target.port}`)
  for (const u of urls) console.log(`[proxy]   手机打开：${u}`)
  console.log(autoLogin ? '[proxy] 自动登录：开（token 由代理交换，无需手抄）' : '[proxy] 自动登录：关（需手动带 ?token=…）')
  if (auth === null) {
    console.log('[proxy] 未启用 Basic Auth：任何能访问到这个端口的人都能操作 dsh（含 bash）')
  } else {
    console.log('[proxy] 已启用 Basic Auth')
  }
  if (injectCss !== null) console.log(`[proxy] 已注入自定义样式（${String(cssFile)}）`)
})

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log('[proxy] 退出')
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 500)
  })
}
