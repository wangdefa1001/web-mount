(function () {
  'use strict';

  // 两种运行环境：
  //   1) 锅巴面板扩展页面(iframe)：地址上带 __apiBase / token，走锅巴接口，自带登录鉴权
  //   2) 独立状态页：同源请求 /__web-mount__，靠 Cookie 鉴权
  var Q = new URLSearchParams(location.search);
  var API_BASE = Q.get('__apiBase') || '';
  var TOKEN = Q.get('token') || '';
  var IS_GUOBA = !!API_BASE;
  var PATH = window.__WM_PATH__ || '/__web-mount__';

  // 站点根路径（Yunzai 若部署在子路径下，这里会带上）
  var BASE = (function () {
    if (!IS_GUOBA) {
      var p = location.pathname;
      return (p.length > PATH.length && p.lastIndexOf(PATH) === p.length - PATH.length)
        ? p.slice(0, p.length - PATH.length) : '';
    }
    var wb = Q.get('__webBase') || '';
    if (wb && wb !== '/') {
      var i = wb.lastIndexOf('/');
      return i > 0 ? wb.slice(0, i) : '';
    }
    return '';
  })();

  var S = window.__WM__ || { routes: [], totals: {}, traffic: [], settings: {}, services: [] };
  var sortKey = '', sortDir = 1, kw = '', timer = null;

  // 配置状态：原始可编辑配置（来自 /config）与是否改过
  var cfg = null;
  var cfgSnap = '';
  var cfgTab = 'quieter';
  // 正在编辑的路由：{ row: 第几条原始路由 | -1 表示新增 }
  var editing = null;

  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (text != null) d.textContent = text;
    return d;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(n) {
    n = Number(n) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'M';
    if (n >= 10000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  }
  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function time(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  /* 相对时间：状态页每 3 秒刷新，绝对时间戳（10-11 03:12:45）每次都要重新读一遍；
     「12 秒前」一眼就知道是不是刚发生过的事。超过一天才退回绝对时间。 */
  function ago(ts) {
    if (!ts) return '—';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 5) return '刚刚';
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return time(ts);
  }
  function dur(ms) {
    if (!ms) return '—';
    if (ms < 1000) return ms + 'ms';
    return (ms / 1000).toFixed(2) + 's';
  }
  function uptime(ms) {
    var s = Math.floor(ms / 1000);
    var d = Math.floor(s / 86400); s %= 86400;
    var h = Math.floor(s / 3600); s %= 3600;
    var m = Math.floor(s / 60); s %= 60;
    if (d) return d + '天' + h + '小时';
    if (h) return h + '小时' + m + '分';
    if (m) return m + '分' + s + '秒';
    return s + '秒';
  }

  var toastTimer = null;
  function toast(msg, kind) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.toggle('err', kind === 'err');
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, kind === 'err' ? 3600 : 2400);
  }

  /* ================================================================== *
   * 确认条：替代原生 confirm()
   *
   * 原生 confirm 会阻塞整个 JS 线程 —— 自动刷新、Toast 全部卡住，而且
   * 样式无法控制、在 iframe 里体验更差。这里用页面内浮层实现，返回 Promise。
   * ================================================================== */
  var cfResolve = null;
  function confirmBox(text) {
    var box = $('confirm');
    if (!box) return Promise.resolve(true);
    box.querySelector('.cf-t').textContent = text;
    box.hidden = false;
    return new Promise(function (resolve) { cfResolve = resolve; });
  }
  function settleConfirm(ok) {
    var box = $('confirm');
    if (box) box.hidden = true;
    if (cfResolve) {
      var r = cfResolve;
      cfResolve = null;
      r(ok);
    }
  }

  /* ---------- 嵌入面板时的适配 ---------- */
  function applyEmbed() {
    document.body.classList.add('embed');
    try {
      var pd = window.parent.document;
      var bg = getComputedStyle(pd.body).backgroundColor || '';
      var m = bg.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)/);
      if (!m) return;
      var alpha = m[4] === undefined ? 1 : parseFloat(m[4]);
      if (alpha <= 0.05) return;
      var lum = (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255;
      document.documentElement.classList.toggle('force-dark', lum < 0.5);
    } catch (e) { /* 跨域，忽略 */ }
  }

  if (IS_GUOBA) {
    applyEmbed();
    try {
      new MutationObserver(applyEmbed).observe(window.parent.document.documentElement, {
        attributes: true, attributeFilter: ['class', 'data-theme', 'style'],
      });
    } catch (e) { /* ignore */ }
  }

  /* ---------- 数据通道 ---------- */
  function fetchJson(url, opts) {
    return fetch(url, opts).then(function (r) {
      if (!r.ok) {
        // 错误体是 JSON（{ ok:false, message }）时把原因带出来，
        // 否则只抛状态码，用户看到的就是一句「保存失败：500」
        return r.text().then(function (t) {
          var msg = String(r.status);
          try {
            var j = JSON.parse(t);
            if (j && j.message) msg = j.message;
          } catch (err) { /* 不是 JSON，就用状态码 */ }
          var e = new Error(msg);
          e.status = r.status;
          throw e;
        });
      }
      return r.json();
    });
  }

  function apiUrl(sub) {
    return IS_GUOBA ? API_BASE + sub : PATH + sub;
  }

  function reqOpts(extra) {
    var o = extra || {};
    o.headers = o.headers || {};
    if (IS_GUOBA) o.headers['guoba-access-token'] = TOKEN;
    else o.credentials = 'same-origin';
    return o;
  }

  function apiGet(sub) {
    return fetchJson(apiUrl(sub), reqOpts()).then(function (d) {
      return (d && d.result !== undefined) ? d.result : d;
    });
  }

  function apiSend(sub, body) {
    var o = reqOpts({ method: 'POST', headers: {} });
    if (body !== undefined) {
      o.headers['content-type'] = 'application/json';
      o.body = JSON.stringify(body);
    }
    return fetchJson(apiUrl(sub), o).then(function (d) {
      return { ok: d.ok !== false, message: d.message || '完成', result: d.result };
    });
  }

  function fetchStatus() {
    if (IS_GUOBA) return apiGet('/data');
    return fetchJson(PATH + '?format=json', { credentials: 'same-origin' });
  }

  /* ================================================================== *
   * 渲染
   * ================================================================== */

  /* 概览卡片。顺序按"想先看到什么"排：能不能用(在线) > 有多少路(路由) >
     跑了多少(请求) > 有没有问题(错误) > 快不快(耗时)。 */
  function renderCards(t) {
    var offline = (t.routes || 0) - (t.online || 0);
    var items = [
      {
        k: '在线后端',
        v: num(t.online),
        cls: offline ? 'bad' : (t.online ? 'ok' : ''),
        sub: '/' + num(t.routes),
        hint: offline ? offline + ' 个连不上' : '全部可达',
      },
      { k: '路由', v: num(t.routes), cls: '', sub: t.auto ? '含 ' + t.auto + ' 自动' : '' },
      { k: '累计请求', v: num(t.req), cls: '', sub: '' },
      { k: '累计错误', v: num(t.err), cls: t.err ? 'bad' : '', sub: t.req ? ((t.err / t.req) * 100).toFixed(1) + '%' : '' },
      { k: '平均耗时', v: t.avgMs ? dur(t.avgMs) : '—', cls: '', sub: '' },
    ];
    var h = '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      h += '<div class="card" title="' + esc(it.hint || '') + '"><span>' + it.k + '</span>' +
        '<div class="v"><b class="' + it.cls + '">' + num(it.v) + '</b>' +
        (it.sub ? '<em>' + esc(it.sub) + '</em>' : '') + '</div></div>';
    }
    $('cards').innerHTML = h;
  }

  function renderSites(list) {
    var el0 = $('sites');
    if (!el0) return;
    var panel = $('sites-panel');
    // 一条入口都没有时整块收起 —— 留个空盒子占地方，还天天提示同一句话，很烦
    if (!list || !list.length) {
      if (panel) panel.hidden = true;
      return;
    }
    if (panel) panel.hidden = false;
    var h = '';
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      var ch = (s.name || '?').trim().charAt(0).toUpperCase();
      h += '<button class="site" type="button" data-i="' + i + '" title="' + esc(BASE + s.path) + '">' +
        '<span class="ic">' + esc(ch) + '</span>' +
        '<span class="smeta"><span class="nm2">' + esc(s.name) + '</span>' +
        '<span class="pth">' + esc(s.path) + '</span></span>' +
        '<span class="dot ' + (s.online ? 'ok' : 'bad') + '" title="' + (s.online ? '在线' : '连不上') + '"></span>' +
        '</button>';
    }
    el0.innerHTML = h;
    var btns = el0.querySelectorAll('.site');
    for (var j = 0; j < btns.length; j++) {
      btns[j].addEventListener('click', function () {
        var idx = Number(this.getAttribute('data-i'));
        var svc = (S.services || [])[idx];
        if (svc) openViewer(svc);
      });
    }
  }

  function renderSpark(tr) {
    var max = 1;
    for (var i = 0; i < tr.length; i++) if (tr[i] > max) max = tr[i];
    var now = Date.now();
    var h = '';
    for (var k = 0; k < tr.length; k++) {
      var v = tr[k];
      var pct = Math.max(2, Math.round(v / max * 100));
      var d = new Date(now - (tr.length - 1 - k) * 1000);
      var label = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
      h += '<div class="bar" style="height:' + pct + '%" title="' + label + ' · ' + v + ' 次"' + (v ? '' : ' data-z="1"') + '></div>';
    }
    $('spark').innerHTML = h;
    var total = 0;
    for (var j = 0; j < tr.length; j++) total += tr[j];
    $('qps').textContent = '合计 ' + total + ' 次 / 峰值 ' + max + ' 次/秒';
  }

  /* 本地配置数组 → 表格行（带未保存改动时用）。
     服务端的 routes 是按「运行时规则」算出来的（含自动派生、按最长路径排序），
     一旦用户改了/删了/加了还没保存，那份数据就和本地对不上了 ——
     所以只要 cfgSnap 与当前 cfg 不一致，表格就以本地 cfg 为准。 */
  function rowsFromCfg() {
    var out = [];
    var rs = cfg.routes || [];
    // 用运行时统计按「目标 + 路径」对上号，把请求数/耗时这些运行数据带过来
    var stats = {};
    var sr = S.routes || [];
    for (var i = 0; i < sr.length; i++) {
      if (sr[i].auto) continue;
      stats[sr[i].matchPath + '|' + sr[i].host + ':' + sr[i].port] = sr[i];
    }
    for (var j = 0; j < rs.length; j++) {
      var c = rs[j];
      var k = (c.matchPath || '') + '|' + (c.host || '127.0.0.1') + ':' + (c.port || 0);
      var st = stats[k] || {};
      out.push({
        name: c.name || c.matchPath || '',
        matchPath: c.matchPath || '',
        matchReferer: c.matchReferer || '',
        matchMethod: c.matchMethod || '',
        host: c.host || '127.0.0.1',
        port: Number(c.port) || 0,
        prefix: c.prefix || '/',
        ws: !!c.ws,
        entry: c.entry,
        refererTokenHeader: c.refererTokenHeader || '',
        auto: false,
        online: !!st.online,
        ping: st.ping,
        count: st.count || 0,
        errors: st.errors || 0,
        lastStatus: st.lastStatus || 0,
        lastAt: st.lastAt || 0,
        lastMs: st.lastMs || 0,
        _idx: j,
      });
    }
    // 自动派生的 /api 行不在配置里，但它是运行时的真实分流，照旧显示在末尾
    for (var a = 0; a < sr.length; a++) {
      if (sr[a].auto) out.push(sr[a]);
    }
    return out;
  }

  /* 路由在「可编辑配置」里的下标。未保存改动时行本身就来自 cfg，
     下标直接带在行上；没改动时用运行时数据 → 按关键字段匹配回 cfg。 */
  function cfgIndex(r) {
    if (r && r._idx !== undefined) return r._idx;
    if (!cfg || !cfg.routes) return -1;
    for (var i = 0; i < cfg.routes.length; i++) {
      var c = cfg.routes[i];
      if (c.matchPath !== r.matchPath) continue;
      if ((c.host || '127.0.0.1') !== (r.host || '127.0.0.1')) continue;
      if (Number(c.port || 0) !== Number(r.port || 0)) continue;
      if ((c.matchReferer || '') !== (r.matchReferer || '')) continue;
      if ((c.matchMethod || '') !== (r.matchMethod || '')) continue;
      if ((c.prefix || '/') !== (r.prefix || '/')) continue;
      return i;
    }
    return -1;
  }

  function filtered() {
    // 有未保存改动时以本地 cfg 为准；否则用服务端算好的运行时数据
    var list = (cfg && isCfgDirty()) ? rowsFromCfg() : (S.routes || []).slice();
    if (kw) {
      var k = kw.toLowerCase();
      list = list.filter(function (r) {
        return (r.name + ' ' + r.matchPath + ' ' + r.matchReferer + ' ' + r.host + ':' + r.port + ' ' + r.prefix)
          .toLowerCase().indexOf(k) >= 0;
      });
    }
    if (sortKey) {
      list.sort(function (a, b) {
        var x = a[sortKey], y = b[sortKey];
        if (sortKey === 'target') { x = a.host + a.port; y = b.host + b.port; }
        if (typeof x === 'string' || typeof y === 'string') {
          x = String(x || ''); y = String(y || '');
          return x.localeCompare(y) * sortDir;
        }
        return ((x || 0) - (y || 0)) * sortDir;
      });
    }
    return list;
  }

  function renderRows() {
    var list = filtered();
    var all = (S.routes || []).length;
    $('cnt').textContent = list.length + (list.length !== all ? ' / ' + all : '');

    if (!list.length) {
      var msg, act = '';
      if (!all) {
        msg = '还没有任何挂载。添加一条路由，把本机某个端口的服务挂到这个地址下。';
        act = canEdit() ? '<div><button class="btn sm primary" id="empty-add">+ 添加第一条路由</button></div>' : '';
      } else {
        msg = '没有匹配「' + kw + '」的路由。';
      }
      $('rows').innerHTML = '<tr><td colspan="9" class="empty">' + esc(msg) + act + '</td></tr>';
      var ea = $('empty-add');
      if (ea) ea.addEventListener('click', function () { openRouteModal(-1); });
      return;
    }

    var h = '';
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      var idx = cfgIndex(r);
      var editable = canEdit() && idx >= 0 && !r.auto;
      var tags = '';
      if (r.matchReferer) tags += '<span class="tag" title="来源需包含此串">来源 ' + esc(r.matchReferer) + '</span>';
      if (r.matchMethod) tags += '<span class="tag">' + esc(r.matchMethod) + '</span>';
      if (r.refererTokenHeader) tags += '<span class="tag" title="从来源页地址的 ?token= 补这个请求头">补 ' + esc(r.refererTokenHeader) + '</span>';
      if (r.ws) tags += '<span class="tag ws">WS</span>';
      if (r.auto) tags += '<span class="tag auto" title="由「自动 /api」派生，不写进 config.json">自动</span>';
      if (r.entry === true) tags += '<span class="tag entry">入口</span>';
      else if (r.entry === false && !r.auto) tags += '<span class="tag off">不进导航</span>';

      var stCls = r.lastStatus >= 400 ? 'st-err' : (r.lastStatus ? 'st-ok' : '');
      var target = esc(r.host) + ':' + esc(r.port) +
        (r.prefix && r.prefix !== '/' ? '<span style="opacity:.6">' + esc(r.prefix) + '</span>' : '');
      // 失败的路由整行标红一点，扫一眼就能定位问题行
      var rowCls = r.errors ? ' has-err' : '';
      var enableCell;
      if (r.auto) {
        enableCell = '<span class="rt-ena-tag" title="自动派生项，只能改它的来源页面">自动</span>';
      } else {
        var on = cfg && idx >= 0 ? !!cfg.routes[idx].enable : true;
        enableCell = '<label class="rt-switch" title="' + (editable ? (on ? '点击停用' : '点击启用') : (canEdit() ? '' : '没有编辑权限')) + '">' +
          '<input type="checkbox" class="rt-enable-cb" data-i="' + idx + '"' + (on ? ' checked' : '') + (editable ? '' : ' disabled') + '>' +
          '<i></i></label>';
      }

      h += '<tr class="' + rowCls.trim() + '">' +
        '<td class="c-en">' + enableCell + '</td>' +
        '<td class="lead"><div class="nm"><span class="dot ' + (r.online ? 'ok' : 'bad') + '" title="' +
          (r.online ? '在线 · ' + r.ping + 'ms' : '无法连接') + '"></span>' + esc(r.name) + '</div>' +
          '<div class="tags"><code>' + esc(r.matchPath) + '</code>' + tags + '</div></td>' +
        '<td data-l="目标"><code>' + target + '</code></td>' +
        '<td class="num" data-l="请求">' + num(r.count) + '</td>' +
        '<td class="num ' + (r.errors ? 'err-n' : '') + '" data-l="错误">' + (r.errors || '—') + '</td>' +
        '<td class="num ' + stCls + '" data-l="状态">' + (r.lastStatus || '—') + '</td>' +
        '<td class="num" data-l="耗时">' + dur(r.lastMs) + '</td>' +
        '<td class="num hide-sm" data-l="最近" style="opacity:.75" title="' + esc(time(r.lastAt)) + '">' + ago(r.lastAt) + '</td>' +
        '<td class="c-act">' +
          (editable
            ? '<button class="btn sm" data-rt-edit="' + idx + '" title="编辑这条路由">编辑</button>' +
              '<button class="btn sm rt-del-btn" data-rt-del="' + idx + '" title="删除这条路由">删除</button>'
            : (r.auto ? '<span class="rt-na" title="自动派生的 /api 分流，改它的来源页面即可">跟随来源页</span>' : '<span class="rt-na">—</span>')) +
        '</td>' +
        '</tr>';
    }
    $('rows').innerHTML = h;
  }

  function renderMeta() {
    var st = S.settings || {};
    var t = S.totals || {};
    $('meta').textContent = (S.routes || []).length + ' 条路由' +
      (t.auto ? '（含 ' + t.auto + ' 条自动 /api）' : '') + ' · 运行 ' + uptime(S.uptime || 0);
    $('foot-info').innerHTML =
      '热重载 ' + (st.autoReload ? '<b style="color:var(--ok)">开启</b>' : '关闭') +
      ' · 调试日志 ' + (st.debug ? '开启' : '关闭') +
      ' · 超时 ' + (st.proxyTimeout || '-') + 'ms' +
      ' · ' + (IS_GUOBA ? '由锅巴鉴权' : '状态页' + (st.secured ? '已加口令' : '未设口令'));
  }

  function render(d) {
    S = d || { routes: [], totals: {}, traffic: [], settings: {}, services: [] };
    renderMeta();
    renderCards(S.totals || {});
    renderSites(S.services || []);
    renderSpark(S.traffic || []);
    renderRows();
  }

  /* ---------- 拉取 ---------- */
  var pulling = false;
  function pull(manual) {
    if (pulling) return;                       // 自动刷新和手动刷新撞上时别叠请求
    pulling = true;
    if (manual) $('btn-refresh').classList.add('spin');
    fetchStatus().then(function (d) {
      render(d);
      if (manual) toast('已刷新');
    }).catch(function (e) {
      if (IS_GUOBA) {
        if (String(e.message) === '401') toast('锅巴登录已失效，请刷新面板', 'err');
        else toast('读取状态失败：' + e.message, 'err');
      } else if (String(e.message) === '401') {
        location.reload();
      } else if (manual) {
        toast('读取状态失败：' + e.message, 'err');
      }
    }).then(function () {
      pulling = false;
      if (manual) setTimeout(function () { $('btn-refresh').classList.remove('spin'); }, 400);
    });
  }

  function act(sub, okMsg) {
    apiSend(sub).then(function (d) {
      toast(d.message || okMsg);
      pull();
    }).catch(function (e) {
      toast('操作失败' + (e && e.message ? '（' + e.message + '）' : ''), 'err');
    });
  }

  /* ---------- 下拉菜单 ---------- */
  function closeMenu() {
    var m = $('menu');
    if (m && !m.hidden) {
      m.hidden = true;
      $('btn-more').setAttribute('aria-expanded', 'false');
    }
  }
  function toggleMenu() {
    var m = $('menu');
    var open = m.hidden;
    m.hidden = !open;
    $('btn-more').setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  /* ---------- 页面查看器 ---------- */
  function openViewer(svc) {
    var url = BASE + svc.path;
    $('viewer-title').textContent = svc.name;
    $('viewer-title').title = url;
    $('viewer-open').setAttribute('href', url);
    $('viewer-frame').setAttribute('src', url);
    $('viewer').hidden = false;
    document.body.style.overflow = 'hidden';
    $('viewer-close').focus();
  }
  function closeViewer() {
    $('viewer').hidden = true;
    $('viewer-frame').setAttribute('src', 'about:blank');
    document.body.style.overflow = '';
  }

  /* ================================================================== *
   * 配置区（内联在页面里，不再有独立抽屉）
   *
   * 布局：路由表既是观察视图也是编辑面板 —— 每行有启用开关、编辑、删除；
   * 表头有「添加路由」「保存并应用」。全局设置放在页面下方的面板里。
   * ================================================================== */
  function canEdit() {
    if (!S.settings || S.settings.configEditor === false) return false;
    if (IS_GUOBA) return true;          // 锅巴已鉴权
    return !!S.settings.secured;        // 独立页必须先设口令
  }

  /* 读取配置。只在首次进入与「还原」时调用 —— 之后所有改动都在内存里，
     避免自动刷新把用户正在填的内容冲掉。 */
  function loadConfig() {
    return apiGet('/config').then(function (d) {
      cfg = d || { routes: [] };
      if (!cfg.routes) cfg.routes = [];
      renderSettings();
      renderRows();
      cfgSnap = snapshotCfg();
      setDirtyUI();
      return cfg;
    }).catch(function (e) {
      toast('读取配置失败：' + e.message, 'err');
    });
  }

  /* 快照直接序列化内存里的 cfg —— 不能走 collectConfig()，那读的是 DOM，
     刚载入时 DOM 还没渲染，快照就会被污染成"一打开就有改动"。 */
  function snapshotCfg() {
    try {
      return JSON.stringify(cfg || {});
    } catch (e) {
      return '';
    }
  }

  function isCfgDirty() {
    return !!cfgSnap && snapshotCfg() !== cfgSnap;
  }

  function setDirtyUI() {
    var dirty = isCfgDirty();
    var msg = $('routes-msg');
    var tb = $('rt-toolbar');
    var save = $('btn-save');
    var can = canEdit();

    if (save) {
      save.disabled = !can || !dirty || !cfg;
      save.classList.toggle('dirty', dirty);
    }
    var note = $('cfg-note');
    if (note) {
      if (can) {
        note.hidden = true;
      } else {
        note.hidden = false;
        note.textContent = IS_GUOBA
          ? '配置编辑已在设置中关闭（configEditor）。可以在这里查看，但不能保存。'
          : '当前没有设置访问口令，为防止公网误改，配置区只读。请先在锅巴面板设置口令，或在锅巴面板里编辑。';
      }
    }
    if (msg) msg.hidden = !cfg || !can;
    if (tb) tb.hidden = !dirty || !can;
    var dn = $('rt-dirty');
    if (dn) dn.textContent = dirty ? '有 ' + countChanges() + ' 项改动尚未保存' : '';
    var add = $('btn-add');
    if (add) add.disabled = !can;
  }

  // 粗略算一下改了哪些能看见的东西，给工具栏一个可读的提示
  function countChanges() {
    var a = JSON.parse(cfgSnap || '{}'), b = cfg || {};
    var n = 0;
    var keys = Object.keys(b);
    for (var i = 0; i < keys.length; i++) {
      if (JSON.stringify(a[keys[i]]) !== JSON.stringify(b[keys[i]])) n++;
    }
    return n;
  }

  function renderSettings() {
    if (!cfg) return;
    $('cfg-autoReload').checked = !!cfg.autoReload;
    $('cfg-debug').checked = !!cfg.debug;
    $('cfg-verboseStartup').checked = !!cfg.verboseStartup;
    $('cfg-statusPage').checked = !!cfg.statusPage;
    $('cfg-allowEmbed').checked = cfg.allowEmbed !== false;
    $('cfg-configEditor').checked = cfg.configEditor !== false;
    $('cfg-refererSameOriginOnly').checked = cfg.refererSameOriginOnly !== false;
    $('cfg-trailingSlashRedirect').checked = cfg.trailingSlashRedirect !== false;
    $('cfg-quietProxyLog').checked = cfg.quietProxyLog !== false;
    $('cfg-quietExtraPaths').value = (cfg.quietExtraPaths || []).join(',');
    $('cfg-proxyTimeout').value = cfg.proxyTimeout || 30000;
    $('cfg-statusToken').value = cfg.statusToken || '';
    renderQuieter();
  }

  function collectConfig() {
    return {
      autoReload: $('cfg-autoReload').checked,
      debug: $('cfg-debug').checked,
      verboseStartup: $('cfg-verboseStartup').checked,
      statusPage: $('cfg-statusPage').checked,
      allowEmbed: $('cfg-allowEmbed').checked,
      configEditor: $('cfg-configEditor').checked,
      refererSameOriginOnly: $('cfg-refererSameOriginOnly').checked,
      trailingSlashRedirect: $('cfg-trailingSlashRedirect').checked,
      quietProxyLog: $('cfg-quietProxyLog').checked,
      quietExtraPaths: $('cfg-quietExtraPaths').value,
      proxyTimeout: Number($('cfg-proxyTimeout').value) || 30000,
      statusToken: $('cfg-statusToken').value,
      routes: (cfg && cfg.routes ? cfg.routes : []).slice(),
    };
  }

  function saveConfig() {
    if (!canEdit() || !cfg) return;
    var data = collectConfig();
    var empty = !data.routes.length;
    var go = function () {
      $('btn-save').disabled = true;
      apiSend('/config', data).then(function (d) {
        toast(d.message || '已保存并生效');
        // 保存后重新取一次配置，让服务端归一化过的值回到界面
        return loadConfig().then(function () { return pull(); });
      }).catch(function (e) {
        toast('保存失败：' + e.message, 'err');
        setDirtyUI();
      });
    };
    if (empty) confirmBox('路由列表为空，保存后将没有任何挂载，确定继续？').then(function (ok) { if (ok) go(); });
    else go();
  }

  /* ---------- 路由编辑弹层 ---------- */
  function routeFormHtml(r) {
    return '<div class="rt-modal-grid">' +
      '<label class="rtf rt-wide"><span>名称</span><input class="rt-name" type="text" placeholder="如 GsCore 面板 / NapCat / 青龙" value="' + esc(r.name || '') + '"></label>' +
      '<label class="rtf"><span>匹配路径 matchPath</span><input class="rt-matchPath" type="text" placeholder="/memes" value="' + esc(r.matchPath || '') + '"></label>' +
      '<label class="rtf"><span>目标 host</span><input class="rt-host" type="text" placeholder="127.0.0.1" value="' + esc(r.host || '127.0.0.1') + '"></label>' +
      '<label class="rtf"><span>目标端口</span><input class="rt-port" type="number" min="1" max="65535" placeholder="3132" value="' + esc(r.port == null || r.port === '' ? '' : r.port) + '"></label>' +
      '<label class="rtf"><span>目标前缀</span><input class="rt-prefix" type="text" placeholder="/ 或 /app" value="' + esc(r.prefix == null ? '/' : r.prefix) + '"></label>' +
      '<label class="rtf"><span>来源包含 matchReferer</span><input class="rt-matchReferer" type="text" placeholder="留空 = 不限" value="' + esc(r.matchReferer || '') + '"></label>' +
      '<label class="rtf"><span>限制方法 matchMethod</span><input class="rt-matchMethod" type="text" placeholder="GET|POST，留空 = 不限" value="' + esc(r.matchMethod || '') + '"></label>' +
      '<label class="rtf"><span>导航入口</span><select class="rt-entry">' +
        '<option value=""' + (r.entry === undefined ? ' selected' : '') + '>自动</option>' +
        '<option value="1"' + (r.entry === true ? ' selected' : '') + '>显示</option>' +
        '<option value="0"' + (r.entry === false ? ' selected' : '') + '>隐藏</option>' +
      '</select></label>' +
      '<div class="rtf rt-wide"><span>开关</span><div class="rt-flags-row">' +
        '<label class="chk" title="该服务需要 WebSocket（如 NapCat 实时日志）时打开">' +
          '<input type="checkbox" class="rt-ws"' + (r.ws ? ' checked' : '') + '>WS</label>' +
        '<label class="chk" title="页面里的前端代码用绝对路径 /api/... 发请求时，自动把 /api 分到这个后端">' +
          '<input type="checkbox" class="rt-autoApi"' + (r.autoApi ? ' checked' : '') + '>自动 /api</label>' +
      '</div></div>' +
      '<label class="rtf rt-wide"><span>凭证头（从来源页地址的 ?token= 补，留空不补）</span>' +
        '<input class="rt-refererTokenHeader" type="text" placeholder="留空 = 不补（如 guoba-access-token）" value="' + esc(r.refererTokenHeader || '') + '"></label>' +
      '</div>' +
      '<p class="cfg-tip">' +
        '<b>/</b> 作为前缀表示剥掉挂载前缀、直接映射到后端根目录；<b>来源</b>与<b>方法</b>留空表示不限。' +
      '</p>';
  }

  function openRouteModal(idx) {
    if (!canEdit() || !cfg) return;
    var r = idx >= 0 ? cfg.routes[idx] : {
      enable: true, name: '', matchPath: '/', host: '127.0.0.1', port: '', prefix: '/',
      ws: false, autoApi: false,
    };
    if (!r) return;
    editing = { row: idx };
    $('rt-modal-title').textContent = idx >= 0 ? '编辑路由' : '新增路由';
    $('rt-modal-body').innerHTML = routeFormHtml(r);
    $('rt-modal').hidden = false;
    document.body.style.overflow = 'hidden';
    var first = $('rt-modal-body').querySelector('.rt-matchPath');
    if (first) { first.focus(); first.select(); }
  }

  function closeRouteModal() {
    $('rt-modal').hidden = true;
    document.body.style.overflow = '';
    $('rt-modal-body').innerHTML = '';
    editing = null;
  }

  function readRouteForm() {
    var b = $('rt-modal-body');
    var entrySel = b.querySelector('.rt-entry').value;
    var r = {
      enable: editing && editing.row >= 0 ? !!cfg.routes[editing.row].enable : true,
      name: b.querySelector('.rt-name').value.trim(),
      matchPath: b.querySelector('.rt-matchPath').value.trim(),
      matchReferer: b.querySelector('.rt-matchReferer').value.trim(),
      matchMethod: b.querySelector('.rt-matchMethod').value.trim(),
      host: b.querySelector('.rt-host').value.trim() || '127.0.0.1',
      port: Number(b.querySelector('.rt-port').value) || 0,
      prefix: b.querySelector('.rt-prefix').value.trim() || '/',
      ws: b.querySelector('.rt-ws').checked,
      autoApi: b.querySelector('.rt-autoApi').checked,
      refererTokenHeader: b.querySelector('.rt-refererTokenHeader').value.trim(),
    };
    if (entrySel === '1') r.entry = true;
    else if (entrySel === '0') r.entry = false;
    return r;
  }

  function saveRouteForm() {
    if (!editing || !cfg) return;
    var r = readRouteForm();
    if (!r.matchPath) { toast('匹配路径不能为空', 'err'); return; }
    if (!r.port) { toast('端口不能为空', 'err'); return; }
    if (editing.row >= 0) cfg.routes[editing.row] = r;
    else cfg.routes.push(r);
    closeRouteModal();
    renderRows();
    setDirtyUI();
    toast('已修改，点「保存并应用」生效');
  }

  function deleteRoute(idx) {
    if (!canEdit() || !cfg || !cfg.routes[idx]) return;
    var r = cfg.routes[idx];
    confirmBox('删除「' + (r.name || r.matchPath) + '」→ ' + (r.host || '127.0.0.1') + ':' + r.port + '？').then(function (ok) {
      if (!ok) return;
      cfg.routes.splice(idx, 1);
      renderRows();
      setDirtyUI();
      toast('已删除，点「保存并应用」生效');
    });
  }

  function toggleRoute(idx, on) {
    if (!canEdit() || !cfg || !cfg.routes[idx]) return;
    cfg.routes[idx].enable = !!on;
    renderRows();
    setDirtyUI();
    toast((on ? '已启用' : '已停用') + '，点「保存并应用」生效');
  }

  /* ---------- 静音日志面板 ----------
   * 单独一块，是因为它最常动：插件一多，框架那条「HTTP GET 请求 { headers }」
   * 会照着 cookie 和 authorization 刷屏。这里把「生效的前缀」直接算出来摆着看，
   * 免得用户不知道写了到底管不管用。
   */
  function normPrefix(s) {
    s = String(s || '').trim();
    if (!s) return '';
    if (s !== '/' && s.charAt(0) !== '/') s = '/' + s;
    if (s.length > 1) s = s.replace(/\/+$/, '');
    return s;
  }

  function parseExtraPaths() {
    var raw = ($('cfg-quietExtraPaths').value || '').split(/[,|\s]+/);
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var p = normPrefix(raw[i]);
      // '/' 等于静音整站，服务端也会丢掉，这里先提示；空串直接忽略
      if (!p) continue;
      if (out.indexOf(p) === -1) out.push(p);
    }
    return out;
  }

  function chip(text, cls, title) {
    return '<span class="chip ' + (cls || '') + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + esc(text) + '</span>';
  }

  // 路由表里会被自动静音的路径（'/' 兜底不算）
  function autoQuietPaths() {
    var out = [];
    var list = (S.routes || []);
    for (var i = 0; i < list.length; i++) {
      var p = list[i].matchPath;
      if (p && p !== '/' && out.indexOf(p) === -1) out.push(p);
    }
    return out;
  }

  function renderQuieter() {
    if (!cfg) return;
    var auto = autoQuietPaths();
    var extra = parseExtraPaths();
    var on = $('cfg-quietProxyLog').checked;

    // 总开关关掉时这些前缀并不会生效，标成 muted 而不是绿色，别让看图的人误会
    var autoCls = on ? 'on' : '';
    var a = '';
    for (var i = 0; i < auto.length; i++) a += chip(auto[i], autoCls, on ? '来自路由表，自动静音' : '总开关已关，当前不生效');
    $('quieter-auto').innerHTML = a || '<span class="muted">还没有挂载任何路径</span>';

    var bad = false;
    var e = '';
    for (var j = 0; j < extra.length; j++) {
      if (extra[j] === '/') { bad = true; e += chip('/', 'bad', '等于静音整站日志，会被忽略'); continue; }
      e += chip(extra[j], on ? 'on' : '', on ? '手填，生效中' : '总开关已关，当前不生效');
    }
    $('quieter-chips').innerHTML = e || '<span class="muted">没有额外的前缀</span>';

    var total = (on ? auto.length : 0) + (on ? extra.length - (bad ? 1 : 0) : 0);
    var msg;
    if (!on) msg = '总开关已关：框架日志一条也不静音（路由表和额外前缀都不会生效）。';
    else if (!total) msg = '当前没有任何前缀生效 —— 框架日志会照常打印。';
    else msg = '生效中：共 ' + total + ' 个前缀，命中它们的请求日志降为 debug。';
    if (on && bad) msg += ' 注意：/ 被忽略了，它会把整站日志都关掉。';
    $('quieter-preview').textContent = msg;
  }

  function addExtraPath(p) {
    var list = parseExtraPaths();
    if (list.indexOf(p) !== -1) return toast(p + ' 已经在列表里');
    list.push(p);
    $('cfg-quietExtraPaths').value = list.join(', ');
    cfg.quietExtraPaths = list;
    renderQuieter();
    setDirtyUI();
  }

  function removeExtraPath(p) {
    var list = parseExtraPaths().filter(function (x) { return x !== p; });
    $('cfg-quietExtraPaths').value = list.join(', ');
    cfg.quietExtraPaths = list;
    renderQuieter();
    setDirtyUI();
  }

  var TABS = { quieter: 1, settings: 1 };
  function switchTab(name) {
    cfgTab = TABS[name] ? name : 'quieter';
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) {
      var on = tabs[i].getAttribute('data-tab') === cfgTab;
      tabs[i].classList.toggle('on', on);
      tabs[i].setAttribute('aria-selected', on ? 'true' : 'false');
    }
    $('pane-quieter').hidden = cfgTab !== 'quieter';
    $('pane-settings').hidden = cfgTab !== 'settings';
    if (cfgTab === 'quieter') renderQuieter();
  }

  /* ================================================================== *
   * 交互绑定
   * ================================================================== */
  var ths = document.querySelectorAll('th[data-k]');
  for (var i = 0; i < ths.length; i++) {
    ths[i].addEventListener('click', function () {
      var k = this.getAttribute('data-k');
      if (sortKey === k) sortDir = -sortDir; else { sortKey = k; sortDir = 1; }
      for (var j = 0; j < ths.length; j++) {
        ths[j].classList.toggle('on', ths[j] === this);
        var a = ths[j].querySelector('.arrow');
        if (a) a.textContent = ths[j] === this ? (sortDir > 0 ? '▲' : '▼') : '▲';
      }
      renderRows();
    });
    // 补上排序箭头占位，避免点击时列宽跳动
    if (!ths[i].querySelector('.arrow')) {
      var ar = el('span', 'arrow', '▲');
      ths[i].appendChild(ar);
    }
  }

  $('q').addEventListener('input', function () { kw = this.value.trim(); renderRows(); });

  $('btn-refresh').addEventListener('click', function () { pull(true); });
  $('btn-more').addEventListener('click', function (e) { e.stopPropagation(); toggleMenu(); });
  $('menu').addEventListener('click', function (e) { e.stopPropagation(); });
  document.addEventListener('click', closeMenu);

  $('btn-reload').addEventListener('click', function () { closeMenu(); act('/reload', '已重载'); });
  $('btn-reset').addEventListener('click', function () {
    closeMenu();
    confirmBox('清空所有请求统计？路由配置不受影响。').then(function (ok) { if (ok) act('/reset', '统计已清空'); });
  });

  // 路由表里的按钮（事件委托，避免每行单独绑定）
  $('rows').addEventListener('click', function (e) {
    var t = e.target;
    if (!t) return;
    var editBtn = t.closest ? t.closest('[data-rt-edit]') : null;
    if (editBtn) {
      openRouteModal(Number(editBtn.getAttribute('data-rt-edit')));
      return;
    }
    var delBtn = t.closest ? t.closest('[data-rt-del]') : null;
    if (delBtn) {
      deleteRoute(Number(delBtn.getAttribute('data-rt-del')));
      return;
    }
  });
  $('rows').addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.classList || !t.classList.contains('rt-enable-cb')) return;
    toggleRoute(Number(t.getAttribute('data-i')), t.checked);
  });

  $('btn-add').addEventListener('click', function () { openRouteModal(-1); });
  $('btn-save').addEventListener('click', function () { saveConfig(); });
  $('rt-reset').addEventListener('click', function () {
    cfgSnap = '';
    loadConfig().then(function () { toast('已还原为磁盘上的配置'); });
  });
  $('rt-discard').addEventListener('click', function () {
    confirmBox('放弃所有未保存的改动？').then(function (ok) {
      if (ok) { cfgSnap = ''; loadConfig(); }
    });
  });

  // 路由编辑弹层
  $('rt-modal-close').addEventListener('click', closeRouteModal);
  $('rt-modal-cancel').addEventListener('click', closeRouteModal);
  $('rt-modal-mask').addEventListener('click', closeRouteModal);
  $('rt-modal-save').addEventListener('click', saveRouteForm);
  $('rt-modal-body').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.target.tagName || '').toLowerCase() === 'input') saveRouteForm();
  });

  // 页签
  var tabs = document.querySelectorAll('.tab');
  for (var t = 0; t < tabs.length; t++) {
    tabs[t].addEventListener('click', function () { switchTab(this.getAttribute('data-tab')); });
  }

  // 全局设置 / 静音日志里的输入也要触发 dirty 标记
  var cfgPanes = [$('pane-settings'), $('pane-quieter')];
  for (var pi = 0; pi < cfgPanes.length; pi++) {
    cfgPanes[pi].addEventListener('input', function () {
      if (!cfg) return;
      syncCfgFromDom();
      setDirtyUI();
    });
    cfgPanes[pi].addEventListener('change', function () {
      if (!cfg) return;
      syncCfgFromDom();
      setDirtyUI();
    });
  }
  // 静音页的两项改动要实时重算预览
  $('cfg-quietExtraPaths').addEventListener('input', renderQuieter);
  $('cfg-quietProxyLog').addEventListener('change', renderQuieter);

  // 点 chip 把前缀追加（或移除）到额外静音框，省得手打
  $('quieter-auto').addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !/chip/.test(t.className || '')) return;
    addExtraPath(t.textContent);
  });
  $('quieter-chips').addEventListener('click', function (e) {
    var t = e.target;
    if (!t || !/chip/.test(t.className || '')) return;
    removeExtraPath(t.textContent);
  });

  // 把面板里当前可见的设置值写回内存里的 cfg —— 这样「有改动」判断才准
  function syncCfgFromDom() {
    if (!cfg) return;
    cfg.autoReload = $('cfg-autoReload').checked;
    cfg.debug = $('cfg-debug').checked;
    cfg.verboseStartup = $('cfg-verboseStartup').checked;
    cfg.statusPage = $('cfg-statusPage').checked;
    cfg.allowEmbed = $('cfg-allowEmbed').checked;
    cfg.configEditor = $('cfg-configEditor').checked;
    cfg.refererSameOriginOnly = $('cfg-refererSameOriginOnly').checked;
    cfg.trailingSlashRedirect = $('cfg-trailingSlashRedirect').checked;
    cfg.quietProxyLog = $('cfg-quietProxyLog').checked;
    cfg.quietExtraPaths = parseExtraPaths();
    cfg.proxyTimeout = Number($('cfg-proxyTimeout').value) || 30000;
    cfg.statusToken = $('cfg-statusToken').value;
  }

  $('viewer-close').addEventListener('click', closeViewer);

  // 确认条按钮
  $('cf-ok').addEventListener('click', function () { settleConfirm(true); });
  $('cf-no').addEventListener('click', function () { settleConfirm(false); });

  /* 键盘：
     Esc    关掉最上层的浮层
     R/F    刷新 / 聚焦搜索（输入框里打字时不触发） */
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      if (!$('confirm').hidden) return settleConfirm(false);
      if (!$('rt-modal').hidden) return closeRouteModal();
      if (!$('menu').hidden) return closeMenu();
      if (!$('viewer').hidden) return closeViewer();
      return;
    }
    var tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'r' || e.key === 'R') { e.preventDefault(); pull(true); }
    else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); $('q').focus(); $('q').select(); }
  });

  // 顶栏吸顶时才加投影（CSS 里静止态是透明的，避免和内容"打架"）
  window.addEventListener('scroll', function () {
    var top = document.querySelector('.top');
    if (top) top.classList.toggle('stuck', window.scrollY > 6);
  }, { passive: true });

  // 退出登录只在独立页有意义；锅巴面板里由锅巴自己管登录
  var lo = $('btn-logout');
  if (lo) {
    if (IS_GUOBA) lo.style.display = 'none';
    else lo.setAttribute('href', PATH + '/logout');
  }

  var auto = $('auto');
  function startAuto() {
    if (timer) clearInterval(timer);
    if (auto.checked) timer = setInterval(function () {
      // 查看器/弹层/确认条打开时不刷新，避免把正在填的内容冲掉
      if (!document.hidden && $('viewer').hidden && $('rt-modal').hidden && $('confirm').hidden) pull();
    }, 3000);
  }
  auto.addEventListener('change', startAuto);

  if (window.__WM__) render(window.__WM__);
  pull();
  loadConfig();
  startAuto();
})();
