/**
 * 独立运行服务器（本地联调 / Docker / Kubernetes 共用）：把「真实后端路由 + 真实 React 客户端」跑在浏览器里，
 * 用于本地开发点击测试（切换页签、跑巡检、看进度、导出报告），也是容器 / K8s 部署的启动入口。
 *
 * 与 scripts/preview.mjs 的区别：preview 生成的是静态快照（不可交互），
 * 本脚本起一个常驻 HTTP 服务，前端是活的 React 应用，后端是 index.js 的真实路由。
 *
 * 实现要点：
 *   1. 后端：构造一个最小 Cordis ctx，调用 index.js 的 apply(ctx)，
 *      从 ctx.webServer.register 里捕获真实 handler，直接喂给 node:http 请求。
 *      不改动插件代码，路由逻辑与生产完全一致。
 *   2. 前端：React 19 只发布 CJS 产物，这里在浏览器里搭一个迷你 CJS 加载器，
 *      把 react / scheduler / react-dom / react-dom-client 四个 CJS 文件装配起来，
 *      再通过 window.__ModuleLoader__ 加载构建好的 client.js 并渲染 Panel。
 *   3. 状态隔离：DSH_DBCHECK_DIR 默认指向 .devserver/state（不污染真实数据）；
 *      容器 / K8s 部署时由外部传入 DSH_DBCHECK_DIR（如挂载卷 /data）持久化。
 *
 * 环境变量：
 *   HOST              监听地址，默认 127.0.0.1（容器 / K8s 设 0.0.0.0 才能对外）
 *   PORT              监听端口，默认 5173（命令行第一个参数优先于 PORT）
 *   DSH_DBCHECK_DIR   状态目录（SQLite 库文件与密钥），默认 .devserver/state
 *
 * 用法：node scripts/dev-server.mjs [port]   默认 127.0.0.1:5173
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// 监听地址与端口：命令行端口优先，其次 HOST / PORT 环境变量，最后默认（本地开发 127.0.0.1:5173）。
// 容器 / K8s 部署时设 HOST=0.0.0.0、PORT=8080 即可对外提供服务。
const host = process.env.HOST || '127.0.0.1'
const port = Number(process.argv[2] || process.env.PORT || 5173)

// 状态目录：默认隔离到 .devserver/state；容器 / K8s 可外部传入 DSH_DBCHECK_DIR（如挂载卷 /data）。
// store.js 在模块加载时读 DSH_DBCHECK_DIR，必须先于 import index.js 设置。
const stateDir = process.env.DSH_DBCHECK_DIR || join(root, '.devserver', 'state')
process.env.DSH_DBCHECK_DIR = stateDir
mkdirSync(stateDir, { recursive: true })

const { apply } = await import('../index.js')

/* ---- 1. 捕获真实后端 handler ---- */

let apiHandler = null

const fakeCtx = {
  logger: {
    info: (...args) => console.log('[dbcheck]', ...args),
    warn: (...args) => console.warn('[dbcheck]', ...args),
  },
  // legacyRejection 用 ctx.get('connection')，返回 undefined 即关闭旧版鉴权
  get: () => undefined,
  // 立即执行 effect，从而触发 webServer.register 与定时调度器
  effect: (fn) => {
    fn()
  },
  // 开发环境不需要 agent 工具
  inject: () => {},
  webServer: {
    register: ({ handler }) => {
      apiHandler = handler
    },
  },
}

apply(fakeCtx)

if (typeof apiHandler !== 'function') {
  console.error('未能捕获后端 handler，退出')
  process.exit(1)
}

/* ---- 2. 浏览器侧 React（迷你 CJS 加载器） ---- */

const CJS_MODULES = [
  ['react', 'node_modules/react/cjs/react.production.js'],
  ['scheduler', 'node_modules/scheduler/cjs/scheduler.production.js'],
  ['react-dom', 'node_modules/react-dom/cjs/react-dom.production.js'],
  ['react-dom/client', 'node_modules/react-dom/cjs/react-dom-client.production.js'],
]

function buildVendorBundle() {
  const defines = CJS_MODULES.map(([id, file]) => {
    const source = readFileSync(join(root, file), 'utf8')

    return `  define(${JSON.stringify(id)}, function (module, exports, require) {\n${source}\n  });`
  })

  return `(function () {
  var process = { env: { NODE_ENV: 'production' } };
  var registry = {};
  var cache = {};
  function define(id, factory) { registry[id] = factory; }
  function require(id) {
    if (cache[id]) return cache[id].exports;
    var factory = registry[id];
    if (!factory) throw new Error('[cjs] module not found: ' + id);
    var module = { exports: {} };
    cache[id] = module;
    factory(module, module.exports, require);
    return module.exports;
  }
${defines.join('\n')}
  window.React = require('react');
  window.ReactDOM = require('react-dom/client');
})();
`
}

const vendorBundle = buildVendorBundle()

/* ---- 2.5 favicon（仓库根目录 icon.svg，同源提供，不引入任何外部图片依赖） ---- */

let iconSvg = null

try {
  iconSvg = readFileSync(join(root, 'icon.svg'))
} catch {
  // 缺 icon.svg 时不阻塞启动，仅不提供 favicon
  iconSvg = null
}

/* ---- 3. 宿主页 ---- */

const HOST_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>数据库巡检</title>
<link rel="icon" type="image/svg+xml" href="/icon.svg">
<style>
  html, body { margin: 0; height: 100%; background: #eef1f4; }
  #root { height: 100%; }
</style>
</head>
<body>
<div id="root"></div>
<script src="/vendor/react-bundle.js"></script>
<script>
  window.__ModuleLoader__ = { load: function (module) { window.__clientModule = module; } };
</script>
<script src="/client.js"></script>
<script>
  (function () {
    var React = window.React;
    var client = window.__clientModule.factory(function (id) {
      return id === 'react' ? React : undefined;
    });
    var root = window.ReactDOM.createRoot(document.getElementById('root'));
    root.render(React.createElement(client.__components.Panel));
  })();
</script>
</body>
</html>
`

/* ---- 4. HTTP 服务 ---- */

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(HOST_HTML)
    return
  }

  if (url.pathname === '/client.js') {
    const body = readFileSync(join(root, 'client.js'))
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
    return
  }

  if (url.pathname === '/vendor/react-bundle.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
    res.end(vendorBundle)
    return
  }

  if (url.pathname === '/icon.svg') {
    if (!iconSvg) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }

    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'content-length': iconSvg.length, 'cache-control': 'public, max-age=86400' })
    res.end(iconSvg)
    return
  }

  if (url.pathname.startsWith('/dbcheck/')) {
    apiHandler(req, res)
    return
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
})

server.listen(port, host, () => {
  const shown = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host

  console.log(`数据库巡检面板已启动：http://${shown}:${port}/`)
  console.log(`  监听：${host}:${port}`)
  console.log(`  状态目录：${stateDir}`)
  console.log('  提示：面板里选「演示实例」即可不连真实数据库跑巡检；Ctrl+C 停止。')
})
