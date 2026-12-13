/* ===========================================================================
 *  悬浮音乐播放器（网易云外链音频 · 单曲随机模式）
 *
 *  它做什么
 *  --------
 *    左下角一个音符按钮 → 点开面板【并且立刻开始播放】
 *    每次打开随机从歌单里挑一首，所以每次进站听到的都不一样
 *
 *  ⚠️ 2026-12 改版：iframe → 原生 <audio>
 *  ---------------------------------------------------------------------------
 *  改之前用的是 music.163.com/outchain/player 那个【跨域 iframe】，
 *  表现是「点开面板只是打开了面板，还得再点 iframe 里的播放键才出声」。
 *
 *  为什么跨域 iframe 做不��「点一下就让播放」：
 *    播放控制在网易那层，我们拿不到它的 play()。
 *    就算 src 里带 &auto=1，浏览器对跨域 iframe 的自动播放还有一道闸：
 *    需要「用户对 iframe 本身」有交互，父页面的点击不算。
 *    实测（CDP Media 域监听）：点开面板 6 秒内 0 个播放器事件。
 *
 *  现在改成自己创建 <audio>：
 *    <audio src="https://music.163.com/song/media/outer/url?id=ID.mp3">
 *  这个地址是【稳定入口】，每次请求都会 302 到一条新鲜的 CDN 地址，
 *  浏览器自己跟着跳。所以我们不保存任何 CDN 直链，
 *  也就没有「直链过期/绑 IP」的问题（那才是旧注释里担心的东西）。
 *
 *  实测通过（2026-12）：
 *    curl 跟随重定向 → 200 / audio/mpeg / 5.2 MB
 *    浏览器 <audio> → loadedmetadata，readyState 3，duration 326s，error 为空
 *    ⚠️ 关键：不要设 crossOrigin。设了之后请求变成 CORS 请求，
 *       而 CDN 不返回 Access-Control-Allow-Origin → 报 error code 4。
 *       普通媒体加载（不带 crossOrigin）不受同源限制。
 *
 *  代价（改版后我们要自己负责的部分）
 *    ① 播放状态、进度、切换、失败重试，全归我们管
 *    ② 某首歌可能 302 到 403/404（版权变动），所以要能自动跳过
 *    ③ 音频仍然直接从 163 CDN 到访客，【不经过 Cloudflare】
 *       —— 这点和原来的 iframe 一样：零 Worker 请求、零带宽
 *
 *  数据从哪来
 *  ----------
 *    /music/playlist.json  —— 由 tools/fetch-music.js 生成，提交在仓库里。
 *    里面是歌单的全部歌曲 ID（当前 408 个）。没有曲名 —— 所以面板标题固定，
 *    不显示歌名（要显示就得再调接口，而网易那个接口不返回 CORS 头）。
 *
 *    ⚠️ 为什么不在浏览器里直接请求网易的歌单接口：不返回 CORS 头，跨域取不到。
 *    为什么不在构建时自动跑 fetch-music：
 *       构建机在海外，访问 music.163.com 容易超时 —— 构建不能依赖外部网络。
 *       所以是【本地手动跑一次，结果提交进仓库】，构建纯离线。
 *
 *  ⚠️ 为什么整块 DOM 挂在 <body> 直属下、不放进 #body-wrap
 *    主题的 PJAX 会替换这几个选择器：
 *        ['head > title', '#config-diff', '#body-wrap',
 *         '#rightside-config-hide', '#rightside-config-show', '.js-pjax']
 *    #body-wrap 是【整个页面主体】。播放器只要不在这些容器里，
 *    PJAX 翻页时就不会被替换 → <audio> 不重建 → 音乐跨页不断。
 *
 *  关于「自动播放」
 *    浏览器禁止无交互的带声音自动播放。
 *    第一次访问 → 访客点一下悬浮按钮（真实用户手势）→ 这一刻才 play()
 *    之后回访 → 从 localStorage 读到"他想听" → 尝试自动开
 *                此时因为该域名此前交互过，Chrome 一般会放行；
 *                真被拦下就静默失败，点一下按钮照常能放。
 *
 *  ⚠️⚠️ 两个踩过的坑（别再犯）
 *
 *    1) 变量名把同名的函数覆盖掉
 *         var close = document.createElement('button');  // 关闭按钮
 *         function close() { ... }                       // 关闭函数，同名！
 *       var 声明会覆盖函数声明。于是 click 里 `close(true)` 变成"把 DOM 元素
 *       当函数调用"，每次都抛 TypeError。
 *       **表现：点悬浮按钮能打开，但再点、点 × 都毫无反应，界面上看不出异常。**
 *       所以下面一律用 closePanel / openPanel / closeBtn，名字不许重。
 *
 *    2) "点面板外面关闭"
 *       看着贴心，实则灾难：点导航链接就是点在容器外面 → 播放器被关掉
 *       → PJAX 翻页后自己收起来。所以干脆不做这一条。
 * ========================================================================= */

(function () {
  'use strict';

  /* ---------------------------------------------------------------- 配置 */

  var CONFIG = {
    // 歌单数据（tools/fetch-music.js 生成）
    dataUrl: '/music/playlist.json',

    // 面板标题（歌单里没有曲名，所以标题固定）
    title: '随机播放',

    // 只在首页显示？false = 全站（配合 PJAX 音乐跨页不断）
    homeOnly: false,

    // 首次来访飘一个"点这里放音乐"的小气泡
    hint: true,

    // 尽量避免连着两次放同一首
    avoidRepeat: true,

    // 单首失败时最多再试几首（有些歌会 302 到 403/404）
    maxRetry: 4,

    // 默认音量（0~1）
    volume: 0.8,

    storageKey: 'vopth:music:on',
    hintKey: 'vopth:music:hint',
    lastKey: 'vopth:music:last',
    volKey: 'vopth:music:vol',

    debug: false,
  };

  /* ---------------------------------------------------------------- 工具 */

  function log() {
    if (CONFIG.debug && window.console) {
      console.log.apply(console, ['[music]'].concat([].slice.call(arguments)));
    }
  }

  function store(key, val) {
    try { localStorage.setItem(key, val); } catch (e) { /* 隐私模式忽略 */ }
  }
  function read(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  function shouldShow() {
    if (!CONFIG.homeOnly) return true;
    var p = window.location.pathname.replace(/index\.html$/, '');
    return p === '/' || p === '';
  }

  function isAdmin() {
    return window.location.pathname.indexOf('/admin') === 0;
  }

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  /* ---------------------------------------------------------------- 图标 */

  /* 双八分音符（♫）—— 一眼就知道是音乐。
     以前用的是同心圆（想画黑胶唱片），缩到 22px 看着像靶心，
     站主原话："这也看不出来是音频播放器啊"。 */
  var ICON_NOTE =
    '<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">' +
    '<path d="M9.4 17.2V6.6l8.8-1.9v10.6" fill="none" stroke="currentColor" ' +
    'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>' +
    '<path d="M9.4 6.6l8.8-1.9" fill="none" stroke="currentColor" ' +
    'stroke-width="2.8" stroke-linecap="round"/>' +
    '<ellipse cx="7" cy="17.6" rx="2.5" ry="2" fill="currentColor" ' +
    'transform="rotate(-16 7 17.6)"/>' +
    '<ellipse cx="15.8" cy="15.7" rx="2.5" ry="2" fill="currentColor" ' +
    'transform="rotate(-16 15.8 15.7)"/>' +
    '</svg>';

  var ICON_SHUFFLE =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
    '<path d="M16 3h5v5M4 20l16.5-16.5M21 16v5h-5M15 15l6 6M4 4l5 5" ' +
    'fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round"/></svg>';

  var ICON_CLOSE =
    '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">' +
    '<path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round"/></svg>';

  var ICON_PLAY =
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
    '<path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';

  var ICON_PAUSE =
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
    '<path d="M8 5h3.2v14H8zM12.8 5H16v14h-3.2z" fill="currentColor"/></svg>';

  /* ------------------------------------------------------- 歌单数据 */

  var playlistCache = null;     // {trackIds: [...], ...}
  var playlistPromise = null;

  function loadPlaylist() {
    if (playlistCache) return Promise.resolve(playlistCache);
    if (playlistPromise) return playlistPromise;

    playlistPromise = fetch(CONFIG.dataUrl, { cache: 'force-cache' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (json) {
        if (!json || !json.trackIds || !json.trackIds.length) {
          throw new Error('playlist.json 里没有 trackIds');
        }
        playlistCache = json;
        log('歌单载入:', json.trackIds.length, '首 |', json.name);
        return json;
      })
      .catch(function (err) {
        log('歌单载入失败:', err && err.message);
        playlistPromise = null;      // 允许下次重试
        throw err;
      });

    return playlistPromise;
  }

  function pickRandomId(trackIds) {
    if (!trackIds || !trackIds.length) return null;
    if (trackIds.length === 1) return String(trackIds[0]);

    var last = read(CONFIG.lastKey);
    for (var i = 0; i < 8; i++) {
      var id = String(trackIds[Math.floor(Math.random() * trackIds.length)]);
      if (!CONFIG.avoidRepeat || id !== last) {
        store(CONFIG.lastKey, id);
        return id;
      }
    }
    // 连抽 8 次都撞上同一首（池子太小），那就认了
    var fallback = String(trackIds[Math.floor(Math.random() * trackIds.length)]);
    store(CONFIG.lastKey, fallback);
    return fallback;
  }

  /**
   * 单曲的音频地址。
   *
   * 这是网易云的【稳定外链入口】，不是 CDN 直链 ——
   * 每次请求它都会 302 到一条新鲜的、带时效签名的 CDN 地址，
   * 由浏览器自己跟随。所以这里存的是入口，永远不会「过期」。
   *
   * ⚠️ 千万别给 <audio> 设 crossOrigin：设了会变成 CORS 请求，
   *    而 CDN 不返回 ACAO 头 → 直接 MEDIA_ERR_SRC_NOT_SUPPORTED（code 4）。
   */
  function songSrc(id) {
    return 'https://music.163.com/song/media/outer/url?id=' + encodeURIComponent(id) + '.mp3';
  }

  /* ---------------------------------------------------------------- 构建 */

  function build() {
    var root = document.createElement('div');
    root.id = 'vopth-music';
    root.className = 'vopth-music';
    root.setAttribute('data-state', 'closed');

    /* ---- 面板 ---- */
    var panel = document.createElement('div');
    panel.className = 'vopth-music-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', '音乐播放器');

    var head = document.createElement('div');
    head.className = 'vopth-music-head';

    var cap = document.createElement('span');
    cap.className = 'vopth-music-title';
    cap.textContent = CONFIG.title;

    var tools = document.createElement('span');
    tools.className = 'vopth-music-tools';

    // ⚠️ 名字不能叫 close（会和 closePanel 冲突，见文件头注释）
    var shuffleBtn = document.createElement('button');
    shuffleBtn.type = 'button';
    shuffleBtn.className = 'vopth-music-iconbtn';
    shuffleBtn.setAttribute('aria-label', '换一首');
    shuffleBtn.title = '换一首';
    shuffleBtn.innerHTML = ICON_SHUFFLE;

    var closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'vopth-music-iconbtn vopth-music-close';
    closeBtn.setAttribute('aria-label', '收起播放器');
    closeBtn.title = '收起';
    closeBtn.innerHTML = ICON_CLOSE;

    tools.appendChild(shuffleBtn);
    tools.appendChild(closeBtn);
    head.appendChild(cap);
    head.appendChild(tools);

    /* ---- 播放条 ---- */
    var body = document.createElement('div');
    body.className = 'vopth-music-body';

    var player = document.createElement('div');
    player.className = 'vopth-music-player';

    var playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'vopth-music-play';
    playBtn.setAttribute('aria-label', '播放');
    playBtn.innerHTML = ICON_PLAY;

    var mid = document.createElement('div');
    mid.className = 'vopth-music-mid';

    var prog = document.createElement('input');
    prog.type = 'range';
    prog.className = 'vopth-music-prog';
    prog.min = '0';
    prog.max = '1000';
    prog.value = '0';
    prog.step = '1';
    prog.setAttribute('aria-label', '播放进度');

    var timeEl = document.createElement('div');
    timeEl.className = 'vopth-music-time';
    timeEl.textContent = '0:00 / 0:00';

    mid.appendChild(prog);
    mid.appendChild(timeEl);

    player.appendChild(playBtn);
    player.appendChild(mid);

    var tip = document.createElement('div');
    tip.className = 'vopth-music-tip';
    tip.textContent = '正在挑一首歌…';

    body.appendChild(player);
    body.appendChild(tip);

    panel.appendChild(head);
    panel.appendChild(body);

    /* ---- 悬浮按钮 ---- */
    var toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'vopth-music-toggle';
    toggleBtn.setAttribute('aria-label', '打开音乐播放器');
    toggleBtn.title = '点我放音乐';
    toggleBtn.innerHTML = ICON_NOTE;

    /* ---- 首次提示气泡 ---- */
    var hintEl = document.createElement('div');
    hintEl.className = 'vopth-music-hint';
    hintEl.textContent = '点这里放音乐';
    if (!CONFIG.hint || read(CONFIG.hintKey) === '1') {
      hintEl.style.display = 'none';
    }

    root.appendChild(panel);
    root.appendChild(toggleBtn);
    root.appendChild(hintEl);

    /* ---------------------------------------------------------- 音频 ---- */

    var audio = document.createElement('audio');
    audio.preload = 'metadata';
    // ⚠️ 绝对不要设 audio.crossOrigin —— 见 songSrc() 上面的注释
    audio.style.display = 'none';
    root.appendChild(audio);

    var vol = parseFloat(read(CONFIG.volKey));
    audio.volume = isFinite(vol) && vol >= 0 && vol <= 1 ? vol : CONFIG.volume;

    var opened = false;
    var loading = false;
    var retries = 0;
    var seeking = false;

    /* ---------------------------------------------------------- 行为 ---- */

    function setPlayIcon(playing) {
      playBtn.innerHTML = playing ? ICON_PAUSE : ICON_PLAY;
      playBtn.setAttribute('aria-label', playing ? '暂停' : '播放');
      toggleBtn.classList.toggle('is-playing', playing);
    }

    function showTip(text) {
      tip.textContent = text;
      tip.style.display = '';
    }

    function hideTip() {
      tip.style.display = 'none';
    }

    /** 载入并播放一首随机曲目 */
    function playRandom() {
      if (loading) return;
      loading = true;
      showTip('正在挑一首歌…');

      loadPlaylist()
        .then(function (json) {
          var id = pickRandomId(json.trackIds);
          if (!id) throw new Error('没有可用曲目');
          log('随机到:', id, '/', json.trackIds.length);
          retries = 0;
          load(id);
        })
        .catch(function (err) {
          log('挑歌失败:', err && err.message);
          showTip('歌单加载失败，再点一次试试');
          loading = false;
        });
    }

    function load(id) {
      audio.src = songSrc(id);
      var p = audio.play();
      // play() 返回 Promise；被自动播放策略拦下时会 reject，这里静默即可
      if (p && p.catch) p.catch(function (e) { log('play 被拒:', e && e.name); });
      loading = false;
    }

    /** 切下一首（失败重试也走这里） */
    function next() {
      if (!playlistCache) { playRandom(); return; }
      var id = pickRandomId(playlistCache.trackIds);
      if (id) load(id);
    }

    /* ---- 音频事件 ---- */

    audio.addEventListener('canplay', function () {
      hideTip();
      setPlayIcon(true);
    });

    audio.addEventListener('play', function () { setPlayIcon(true); });
    audio.addEventListener('pause', function () { setPlayIcon(false); });

    audio.addEventListener('error', function () {
      // 有些歌会 302 到 403/404（版权变动/下架）。自动换一首，最多试几次。
      if (retries < CONFIG.maxRetry) {
        retries++;
        log('这首放不了（code ' + (audio.error ? audio.error.code : '?') + '），换一首');
        next();
      } else {
        showTip('这首歌放不了，点点「换一首」');
        setPlayIcon(false);
        loading = false;
      }
    });

    audio.addEventListener('ended', function () {
      retries = 0;
      next();                       // 放完自动接下一首
    });

    audio.addEventListener('timeupdate', function () {
      if (seeking) return;
      var d = audio.duration || 0;
      var c = audio.currentTime || 0;
      prog.value = d > 0 ? String(Math.round((c / d) * 1000)) : '0';
      timeEl.textContent = fmtTime(c) + ' / ' + fmtTime(d);
    });

    audio.addEventListener('loadedmetadata', function () {
      prog.value = '0';
      timeEl.textContent = '0:00 / ' + fmtTime(audio.duration);
    });

    /* ---- 控件 ---- */

    playBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (audio.paused) {
        if (!audio.src) { playRandom(); return; }
        var p = audio.play();
        if (p && p.catch) p.catch(function () {});
      } else {
        audio.pause();
      }
    }, false);

    // 拖动进度条 = seek
    prog.addEventListener('input', function () {
      seeking = true;
      var d = audio.duration || 0;
      if (d > 0) {
        var t = (Number(prog.value) / 1000) * d;
        timeEl.textContent = fmtTime(t) + ' / ' + fmtTime(d);
      }
    });
    prog.addEventListener('change', function () {
      var d = audio.duration || 0;
      if (d > 0) audio.currentTime = (Number(prog.value) / 1000) * d;
      seeking = false;
    });

    /* ---- 开关面板 ---- */

    function openPanel(remember) {
      if (opened) return;
      opened = true;
      root.setAttribute('data-state', 'open');
      toggleBtn.classList.add('is-active');
      toggleBtn.setAttribute('aria-label', '收起音乐播放器');
      if (remember !== false) store(CONFIG.storageKey, '1');

      // 关键：这一层是用户手势里同步调用的。
      // 有 src 就续播，没 src 才去异步挑歌（挑完在 Promise 里 play，
      // 此时粘性手势还在，Chrome 一般仍放行）。
      if (audio.src) {
        if (audio.paused) {
          var p = audio.play();
          if (p && p.catch) p.catch(function () {});
        }
      } else {
        playRandom();
      }
      log('opened');
    }

    /**
     * 收起面板 = 只把面板藏起来，【不暂停】。
     *
     * 为什么：站主要的是"后台播放"——收起来还能听的才是背景音乐，
     * 一收就停那不叫背景音乐。所以这里不碰 audio.pause()。
     *
     * 那怎么停：重新打开面板 → 点暂停键。
     * 为了让人知道"现在还在响"，悬浮按钮会在播放时加 .is-playing
     * （见 CSS 里那个呼吸的圆环），收起状态下也一直有。
     */
    function closePanel(remember) {
      if (!opened) return;
      opened = false;
      root.setAttribute('data-state', 'closed');
      toggleBtn.classList.remove('is-active');
      toggleBtn.setAttribute('aria-label', '展开音乐播放器');
      if (remember !== false) store(CONFIG.storageKey, '0');
      log('closed（继续播放）');
    }

    toggleBtn.addEventListener('click', function () {
      dismissHint();
      if (opened) { closePanel(true); } else { openPanel(true); }
    }, false);

    closeBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      closePanel(true);
    }, false);

    // 换一首
    shuffleBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (!opened) openPanel(true);
      else { retries = 0; next(); }
    }, false);

    hintEl.addEventListener('click', function () {
      dismissHint();
      openPanel(true);
    }, false);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && opened) closePanel(true);
    }, false);

    /* 记住音量（拖动进度条不涉及，这里只跟随系统音量变化的机会不多，
       留给以后接音量控件用） */
    audio.addEventListener('volumechange', function () {
      store(CONFIG.volKey, String(audio.volume));
    });

    /* 回访：上次开着就自动开。
       这一步不在用户手势里，所以首次访问会被浏览器拦下；
       但访客之前点过一次，浏览器认为这个域名"交互过"，一般就能真出声。 */
    if (read(CONFIG.storageKey) === '1') {
      dismissHint();
      openPanel(false);
    }

    return root;
  }

  function dismissHint() {
    var h = document.querySelector('.vopth-music-hint');
    if (h && h.style.display !== 'none') {
      h.style.display = 'none';
      store(CONFIG.hintKey, '1');
    }
  }

  /* ---------------------------------------------------------------- 挂载 */

  function mount() {
    if (isAdmin()) return;
    if (document.getElementById('vopth-music')) return;   // 防重复
    if (!shouldShow()) return;

    // ⚠️ 关键：挂在 <body> 直属下，不能放进 #body-wrap（那是 PJAX 的替换目标）
    document.body.appendChild(build());
    log('mounted');
  }

  if (document.body) {
    mount();
  } else {
    document.addEventListener('DOMContentLoaded', mount, false);
  }

  /* PJAX 不需要任何处理：
     播放器在 #body-wrap 之外，翻页时 PJAX 碰不到它，脚本也不会重跑。 */
})();
