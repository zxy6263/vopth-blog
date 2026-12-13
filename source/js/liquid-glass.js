/**
 * 液态玻璃的边缘折射（SDF 位移图）
 * ===========================================================================
 *
 *  来源
 *    shuding/liquid-glass（https://github.com/shuding/liquid-glass）
 *    原版是「粘到 console 就能拖动的玻璃块」演示；这里只搬核心：
 *    用 canvas 逐像素算有向距离场（SDF），生成 feDisplacementMap 的位移图。
 *
 *  为什么它比噪声好
 *    feTurbulence 造噪声当位移图 —— 方向随机，边缘看起来「发毛」。
 *    这里用圆角矩形的 SDF：位移方向从边缘指向中心，边缘像真的鼓起一块。
 *    而且 SDF 在中间距离值必然很大 → 位移为 0，
 *    所以【不需要 mask 裁剪】，中间天生干净。
 *
 *  ⚠️ 前提：背后必须「有东西可推」
 *    backdrop-filter 推的是元素背后已经画好的像素。
 *    背后是纯白（比如正文白卡片、以及页面大部分区域的浅色底）时，
 *    推开白色还是白色 —— 实测逐像素差异恒为 0，接了只是白烧 GPU。
 *
 *    所以【只给导航栏挂】。它是全站唯一压在彩色 banner 图上的玻璃层。
 *
 *    试过、但撤掉的：左下角音乐控件（面板 330px + 圆钮 54px）。
 *    滤镜链路是通的（把 scale 拉到 200 能明显看到周围被扭开），
 *    但正常参数下测出来最大差只有 0~6：
 *      ① 背后基本是白卡片，没有可推的内容；
 *      ② 它自带 blur(16px) / blur(22px)，4~6px 的位移会被彻底抹平
 *         （把模糊降到 4px、位移提到 scale 24 也只有 6~15）。
 *    两个原因叠在一起，注定看不见，所以不挂。
 *
 *  和原版的差别
 *    1. 原版尺寸/形状写死成 0.3 / 0.2 / 0.6（给 300×200 的演示块调的）。
 *       这里把边缘带宽和位移上限都改成【像素】为单位 ——
 *       否则 1251px 宽的导航栏，边缘横向位移会算成 219px，整条推成糊。
 *    2. 原版 fixed + 可拖动；这里绑定到现有元素，不创建任何可见容器。
 *    3. 加 ResizeObserver：宽度变了位移图必须重算，否则比例错位。
 *       音乐面板是展开才有的元素，所以还要等它出现。
 */

(function () {
  'use strict';

  if (window.__vopthLiquidGlass) return;
  window.__vopthLiquidGlass = true;

  var NS = 'http://www.w3.org/2000/svg';
  var XLINK = 'http://www.w3.org/1999/xlink';

  // 位移图分辨率上限：太大 canvas 会很慢，1:1 肉眼看不出差别
  var MAX_W = 1600;

  /**
   * 要挂折射的元素表。
   * band / maxShift / radius 的单位都是像素 —— 见文件开头「和原版的差别」第 1 条。
   *
   * 目前只有导航栏。为什么不加音乐控件，见文件开头「前提」那段。
   */
  var TARGETS = [
    {
      sel: '#nav',
      fid: 'vw-sdf-lens', mid: 'vw-sdf-map', did: 'vw-sdf-disp',
      band: 8, maxShift: 5, radius: 0,
    },
  ];

  // ---- SDF 工具（照搬原版）----------------------------------------------
  function smoothStep(a, b, t) {
    t = Math.max(0, Math.min(1, (t - a) / (b - a)));
    return t * t * (3 - 2 * t);
  }

  function len2(x, y) {
    return Math.sqrt(x * x + y * y);
  }

  function roundedRectSDF(x, y, halfW, halfH, r) {
    var qx = Math.abs(x) - halfW + r;
    var qy = Math.abs(y) - halfH + r;
    return Math.min(Math.max(qx, qy), 0) + len2(Math.max(qx, 0), Math.max(qy, 0)) - r;
  }

  // ---- 每个目标一把 canvas（尺寸不同，不能共用）-------------------------
  var canvases = {};

  function getCtx(key, w, h) {
    var c = canvases[key];
    if (!c) {
      c = document.createElement('canvas');
      c.style.display = 'none';
      canvases[key] = c;
    }
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    return c.getContext('2d', { willReadFrequently: true });
  }

  /**
   * 生成一张位移图，并把结果写进对应的 SVG 滤镜。
   * 返回 true 表示成功。
   */
  function buildMap(cfg, el) {
    var filterEl = document.getElementById(cfg.fid);
    var feImage = document.getElementById(cfg.mid);
    var dispMap = document.getElementById(cfg.did);
    if (!filterEl || !feImage || !dispMap) return false;

    var rect = el.getBoundingClientRect();
    var W = Math.round(rect.width);
    var H = Math.round(rect.height);
    if (W < 2 || H < 2) return false;

    var scaleDown = W > MAX_W ? MAX_W / W : 1;
    var w = Math.max(1, Math.round(W * scaleDown));
    var h = Math.max(1, Math.round(H * scaleDown));

    var ctx = getCtx(cfg.fid, w, h);
    var data = new Uint8ClampedArray(w * h * 4);
    var raw = new Float32Array(w * h * 2);
    var maxAbs = 0.0001;

    var halfW = W / 2;
    var halfH = H / 2;

    for (var py = 0; py < h; py++) {
      for (var px = 0; px < w; px++) {
        // 像素坐标 → 以中心为原点（用原始像素，不能用归一化 —— 见上文第 1 条）
        var x = (px / w) * W - halfW;
        var y = (py / h) * H - halfH;

        var d = roundedRectSDF(x, y, halfW, halfH, cfg.radius);

        // d 内部为负：d = -band 时 e=0，d = 0（边界）时 e=1
        var e = smoothStep(cfg.band, 0, -d);

        var ddx = 0, ddy = 0;
        if (e > 0) {
          var rr = Math.sqrt(x * x + y * y);
          if (rr > 0.0001) {
            // 位移方向：指向中心；幅度按像素限死
            var mag = e * cfg.maxShift;
            ddx = (-x / rr) * mag;
            ddy = (-y / rr) * mag;
          }
        }

        var idx = py * w + px;
        raw[idx * 2] = ddx;
        raw[idx * 2 + 1] = ddy;

        var a = Math.abs(ddx), b = Math.abs(ddy);
        if (a > maxAbs) maxAbs = a;
        if (b > maxAbs) maxAbs = b;
      }
    }

    // 编码：RG = ±位移（0.5 表示不动）
    var i4 = 0, i2 = 0;
    for (var i = 0; i < w * h; i++) {
      var r = raw[i2++] / maxAbs * 0.5 + 0.5;
      var g = raw[i2++] / maxAbs * 0.5 + 0.5;
      data[i4++] = r * 255;
      data[i4++] = g * 255;
      data[i4++] = 0;
      data[i4++] = 255;
    }

    ctx.putImageData(new ImageData(data, w, h), 0, 0);

    var href = canvasToDataUrl(ctx, w, h);
    feImage.setAttributeNS(XLINK, 'href', href);
    feImage.setAttribute('href', href);
    feImage.setAttribute('width', String(W));
    feImage.setAttribute('height', String(H));

    dispMap.setAttribute('scale', String(maxAbs * 2));

    // 滤镜区域必须覆盖整个元素，否则边缘会被裁
    filterEl.setAttribute('x', '0');
    filterEl.setAttribute('y', '0');
    filterEl.setAttribute('width', String(W));
    filterEl.setAttribute('height', String(H));

    return true;
  }

  function canvasToDataUrl(ctx, w, h) {
    try {
      return ctx.canvas.toDataURL('image/png');
    } catch (e) {
      return '';
    }
  }

  // ---- 调度 -------------------------------------------------------------
  var raf = 0;
  var dirty = {};

  function schedule(cfg) {
    dirty[cfg.fid] = cfg;
    if (raf) return;
    raf = requestAnimationFrame(function () {
      raf = 0;
      var keys = Object.keys(dirty);
      for (var i = 0; i < keys.length; i++) {
        var c = dirty[keys[i]];
        var el = document.querySelector(c.sel);
        if (!el) continue;
        try { buildMap(c, el); } catch (e) { /* 不影响页面 */ }
      }
      dirty = {};
    });
  }

  var observed = {};

  function attach(cfg) {
    if (observed[cfg.fid]) return true;
    var el = document.querySelector(cfg.sel);
    if (!el) return false;

    observed[cfg.fid] = true;
    schedule(cfg);

    // 尺寸一变就得重算（面板展开、窗口缩放、字体加载）
    if (window.ResizeObserver) {
      var ro = new ResizeObserver(function () { schedule(cfg); });
      ro.observe(el);
    }
    return true;
  }

  /**
   * 音乐控件是 JS 运行时创建、而且是展开后才量得到尺寸的，
   * 所以这里做几轮重试，谁先出现就先挂谁。
   */
  function boot() {
    var tries = 0;
    var MAX_TRIES = 20;

    function tick() {
      tries++;
      var allDone = true;
      for (var i = 0; i < TARGETS.length; i++) {
        if (!attach(TARGETS[i])) allDone = false;
      }
      if (allDone || tries >= MAX_TRIES) return;
      setTimeout(tick, 250);
    }
    tick();

    window.addEventListener('resize', function () {
      for (var i = 0; i < TARGETS.length; i++) schedule(TARGETS[i]);
    }, { passive: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // PJAX 换页后导航栏高度可能变，重建一次
  document.addEventListener('pjax:complete', function () {
    setTimeout(function () {
      for (var i = 0; i < TARGETS.length; i++) schedule(TARGETS[i]);
    }, 150);
  });
})();
