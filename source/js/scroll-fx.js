/**
 * 滚动缓入（模糊）+ 卡片 3D 倾斜
 * ===========================================================================
 *
 *  ⚠️ 设计前提：这个脚本绝不能让页面内容不可见。
 *   第一版只靠 IntersectionObserver，结果进了关于页整页空白 ——
 *   25 个元素全卡在 vw-reveal-wait（opacity 0），observer 没触发，
 *   而元素自己不知道「我该显示了」。任何观察类动画都有这个风险
 *   （observer 被 GC、元素在 observe 后被替换、浏览器标签页冻结……）。
 *   具体原因可以慢慢查，但「白屏」这个后果一次都不能有）。
 *
 *   所以现在分三层，任何一层活着都能让内容出现：
 *     1. 观察时已经在视口里 -> 立刻展开，不进等待态
 *     2. 只有视口下方的才加 vw-reveal-wait 并交给 observer
 *     3. 兜底：定时 + 滚动时检查，凡【真的在视口内】还没展开的一律强制展开
 *
 *  重放（2026-12 改）
 *   原来展开后就 unobserve，元素这辈子只动一次。
 *   现在改成双向：
 *     · 进入「视口下沿上方 8%」的线 -> 展开（模糊 -> 清晰）
 *     · 完全离开视口 -> 重新挂回等待态，下次再进来重新展开
 *   两个 observer 用不同的 rootMargin 制造迟滞，避免卡在边界上反复抖动。
 *
 *  为什么兜底不能像以前那样把「视口上方」的也展开
 *   以前 r.top < vh 会把所有负 top 的（已经在视口上方的）也展开 ——
 *   对一次性动画无害，但会让重放永远失效（元素在视口外被提前拉成清晰态）。
 *   现在必须要求「真的和视口相交」：top < vh && bottom > 0。
 */

(function () {
  'use strict';

  if (window.__vopthScrollFx) return;
  window.__vopthScrollFx = true;

  var reduceMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  var REVEAL_SELECTORS = [
    '#recent-posts .recent-post-item',
    '#article-container > *',
    '.flink-list-item',
    '.card-widget',
    '#pagination .page-number',
  ];

  var STAGGER = 45;          // 同一批进入的元素之间错开多少毫秒
  var MAX_STAGGER = 260;     // 错开总量封顶（否则翻到第 30 篇时延迟会累加到 1 秒以上）
  var FAILSAFE_DELAY = 1200;
  var SETTLE_MS = 700;       // 过渡时长 + 余量，过了就把 transitionDelay 清掉

  var showObs = null;        // 进入 -> 展开
  var hideObs = null;        // 完全离开 -> 收回等待态

  // ======================================================================
  // 展开 / 收回
  // ======================================================================
  function reveal(el, delay) {
    if (!el.classList.contains('vw-reveal-wait') && el.dataset.vwRevealed === '1') {
      // 已经是展开态，别重复触发（会把过渡打断再重来）
      return;
    }
    var d = delay || 0;
    el.style.transitionDelay = d + 'ms';
    // 摘掉等待态、挂上展开态。两个类都在 CSS 里定义，不靠顺序取胜。
    el.classList.remove('vw-reveal-wait');
    el.classList.add('vw-reveal-in');
    el.dataset.vwRevealed = '1';

    setTimeout(function () {
      el.style.transitionDelay = '';
      // 展开完成后回到自然态：既不等待也不在动画态，
      // 这样下次要收回时重新加 vw-reveal-wait 就是干净的起点。
      el.classList.remove('vw-reveal-in');
    }, d + SETTLE_MS);
  }

  /**
   * 收回等待态（为下次进入重放）。
   * 只在元素【完全离开视口】时调用 —— 由 hideObs 保证。
   */
  function hide(el) {
    if (el.dataset.vwRevealed !== '1') return;   // 本来就没展开，不用管
    el.style.transitionDelay = '0ms';
    el.classList.remove('vw-reveal-in');
    el.classList.add('vw-reveal-wait');
    el.dataset.vwRevealed = '0';
  }

  function revealAll() {
    var all = document.querySelectorAll('[data-vw-reveal="1"]');
    for (var i = 0; i < all.length; i++) reveal(all[i], 0);
  }

  // ======================================================================
  // 收集
  // ======================================================================
  function collectTargets() {
    var out = [];
    for (var i = 0; i < REVEAL_SELECTORS.length; i++) {
      var nodes = document.querySelectorAll(REVEAL_SELECTORS[i]);
      for (var j = 0; j < nodes.length; j++) {
        var el = nodes[j];
        if (el.dataset.vwReveal === '1') continue;
        var r = el.getBoundingClientRect();
        if (r.height < 24) continue;      // 分隔线、空行不做动画
        el.dataset.vwReveal = '1';
        out.push(el);
      }
    }
    return out;
  }

  // ======================================================================
  // 观察
  // ======================================================================
  function initObservers() {
    if (!('IntersectionObserver' in window)) {
      revealAll();
      return;
    }

    var targets = collectTargets();
    if (!targets.length) return;

    var vh = window.innerHeight || document.documentElement.clientHeight;
    var line = vh * 0.92;                 // 露出 8% 以上才算「进入」
    var instant = [];
    var deferred = [];

    for (var i = 0; i < targets.length; i++) {
      var r = targets[i].getBoundingClientRect();
      if (r.top < line && r.bottom > 0) instant.push(targets[i]);
      else deferred.push(targets[i]);
    }

    // ① 视口内的直接展开，连等待态都不加 —— 防白屏第一道保险
    for (var a = 0; a < instant.length; a++) {
      reveal(instant[a], Math.min(a * STAGGER, MAX_STAGGER));
    }

    if (!deferred.length) return;

    // ② 视口下方的进入等待 + 观察
    if (!showObs) {
      showObs = new IntersectionObserver(function (entries) {
        var batch = [];
        for (var k = 0; k < entries.length; k++) {
          if (entries[k].isIntersecting) batch.push(entries[k].target);
        }
        if (!batch.length) return;
        // 同一批按视觉顺序错开，而不是按 observer 的回调顺序
        batch.sort(function (x, y) {
          return x.getBoundingClientRect().top - y.getBoundingClientRect().top;
        });
        for (var m = 0; m < batch.length; m++) {
          reveal(batch[m], Math.min(m * STAGGER, MAX_STAGGER));
        }
      }, {
        rootMargin: '0px 0px -8% 0px',    // 底部收 8%，露出更多才算进入
        threshold: 0.01,
      });
    }

    // ③ 完全离开视口才收回。
    //    rootMargin 不收缩（0），所以「不再相交」= 真的整个出了视口，
    //    与上面那条 -8% 之间形成迟滞，不会在边界反复抖。
    if (!hideObs) {
      hideObs = new IntersectionObserver(function (entries) {
        for (var k = 0; k < entries.length; k++) {
          if (!entries[k].isIntersecting) hide(entries[k].target);
        }
      }, {
        rootMargin: '0px 0px 0px 0px',
        threshold: 0,
      });
    }

    for (var b = 0; b < deferred.length; b++) {
      deferred[b].classList.add('vw-reveal-wait');
      deferred[b].dataset.vwRevealed = '0';
      showObs.observe(deferred[b]);
      hideObs.observe(deferred[b]);
    }

    // ④ 第二道保险
    setTimeout(failsafe, FAILSAFE_DELAY);
  }

  // ======================================================================
  // 兜底：凡【真的在视口内】还挂着等待态的，一律展开
  // ----------------------------------------------------------------------
  // 注意条件必须是「与视口相交」（top < vh && bottom > 0），
  // 不能只写 top < vh —— 后者会把视口上方已隐藏的元素也拉成展开态，
  // 于是向上滚动时永远不会重放。
  // ======================================================================
  function failsafe() {
    var stuck = document.querySelectorAll('.vw-reveal-wait');
    if (!stuck.length) return;

    var vh = window.innerHeight || document.documentElement.clientHeight;
    for (var i = 0; i < stuck.length; i++) {
      var r = stuck[i].getBoundingClientRect();
      if (r.top < vh && r.bottom > 0) reveal(stuck[i], 0);
    }
  }

  var scrollPending = false;
  function onScroll() {
    if (scrollPending) return;
    scrollPending = true;
    requestAnimationFrame(function () {
      scrollPending = false;
      failsafe();
    });
  }

  // ======================================================================
  // 卡片 3D 倾斜
  // ======================================================================
  var TILT_SELECTOR = '.recent-post-item';
  var MAX_TILT = 8;              // 最大倾斜角度（度）
  var PERSPECTIVE = 900;         // 透视距离（px）
  var TILT_RESET_MS = 260;       // 与 CSS .tilt-reset 的 transition 时长一致
  var TILT_TAU = 70;             // 倾斜缓动时间常数（ms）：约 210ms 到位，避免入场上头

  var canHoverTilt = !reduceMotion && window.matchMedia &&
    window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  var tiltPointer = null;        // 最近指针位置 { x, y }
  var tiltActive = null;         // 当前倾斜的卡片
  var tiltRect = null;           // 倾斜前（未旋转）的卡片矩形，避免用旋转后的 bbox 自反馈
  var tiltDirty = true;
  var tiltRaf = 0;
  var tiltLastTs = 0;
  var tiltCur = { rx: 0, ry: 0 };
  var tiltTarget = { rx: 0, ry: 0 };

  function setupTiltCards() {
    var cards = document.querySelectorAll(TILT_SELECTOR);
    for (var i = 0; i < cards.length; i++) {
      var card = cards[i];
      if (card.classList.contains('tilt-ready')) continue;
      card.classList.add('tilt-ready');
    }
  }

  // 读未旋转时的布局矩形：旋转后的 getBoundingClientRect 是外接框，
  // 拿它当基准会让角度越算越偏，所以读前先摘掉 inline transform 再还原。
  function measureTiltRect(card) {
    var prev = card.style.transform;
    if (prev) card.style.transform = '';
    var r = card.getBoundingClientRect();
    if (prev) card.style.transform = prev;
    return r;
  }

  function resetTiltCard(card) {
    if (!card) return;
    card.style.transform = '';
    card.classList.remove('tilt-active');
    card.classList.add('tilt-reset');
    clearTimeout(card._tiltResetTimer);
    card._tiltResetTimer = setTimeout(function () {
      card.classList.remove('tilt-reset');
    }, TILT_RESET_MS + 40);
  }

  function setTiltCard(card) {
    if (card === tiltActive) return;
    var prev = tiltActive;
    if (tiltRaf) { cancelAnimationFrame(tiltRaf); tiltRaf = 0; }
    tiltActive = card || null;
    tiltRect = null;
    tiltDirty = true;
    tiltLastTs = 0;
    if (prev) resetTiltCard(prev);
    if (tiltActive) {
      // 进场从水平状态开始缓入
      tiltCur.rx = 0;
      tiltCur.ry = 0;
    }
  }

  function updateTiltTarget(card, x, y) {
    if (tiltDirty || !tiltRect) {
      tiltRect = measureTiltRect(card);
      tiltDirty = false;
    }
    var r = tiltRect;
    if (!r || !r.width || !r.height) return;

    var px = Math.min(1, Math.max(0, (x - r.left) / r.width));
    var py = Math.min(1, Math.max(0, (y - r.top) / r.height));
    // 反方向旋转：鼠标在哪一侧，哪一侧就朝观察者抬起来（“跟手”）
    tiltTarget.rx = (py - 0.5) * 2 * MAX_TILT;
    tiltTarget.ry = (0.5 - px) * 2 * MAX_TILT;
  }

  function renderTilt() {
    if (!tiltActive) return;
    var card = tiltActive;
    clearTimeout(card._tiltResetTimer);
    card.classList.remove('tilt-reset');
    card.classList.add('tilt-active');
    card.style.transform =
      'perspective(' + PERSPECTIVE + 'px) rotateX(' + tiltCur.rx.toFixed(2) +
      'deg) rotateY(' + tiltCur.ry.toFixed(2) + 'deg)';
  }

  function stepTilt(ts) {
    tiltRaf = 0;
    if (!tiltActive) return;
    var dt = tiltLastTs ? Math.min(50, ts - tiltLastTs) : 16;
    tiltLastTs = ts;
    var kTilt = 1 - Math.exp(-dt / TILT_TAU);
    tiltCur.rx += (tiltTarget.rx - tiltCur.rx) * kTilt;
    tiltCur.ry += (tiltTarget.ry - tiltCur.ry) * kTilt;

    var done =
      Math.abs(tiltTarget.rx - tiltCur.rx) < 0.01 &&
      Math.abs(tiltTarget.ry - tiltCur.ry) < 0.01;
    if (done) {
      tiltCur.rx = tiltTarget.rx;
      tiltCur.ry = tiltTarget.ry;
    }

    renderTilt();
    if (!done) tiltRaf = requestAnimationFrame(stepTilt);
  }

  function startTilt() {
    if (!tiltRaf) {
      tiltLastTs = 0;
      tiltRaf = requestAnimationFrame(stepTilt);
    }
  }

  function onTiltPointerMove(e) {
    tiltPointer = { x: e.clientX, y: e.clientY };
    var card = e.target && e.target.closest ? e.target.closest(TILT_SELECTOR) : null;
    if (card && !card.classList.contains('tilt-ready')) setupTiltCards();
    setTiltCard(card);
    if (tiltActive) {
      updateTiltTarget(tiltActive, e.clientX, e.clientY);
      startTilt();
    }
  }

  // 滚动时卡片会在静止的鼠标下方移动：重新找指针下的卡片并更新基准矩形
  function onTiltScroll() {
    if (!tiltPointer) return;
    var under = document.elementFromPoint(tiltPointer.x, tiltPointer.y);
    var card = under && under.closest ? under.closest(TILT_SELECTOR) : null;
    setTiltCard(card);
    if (tiltActive) {
      tiltDirty = true;
      updateTiltTarget(tiltActive, tiltPointer.x, tiltPointer.y);
      startTilt();
    }
  }

  function onTiltResize() {
    if (!tiltActive || !tiltPointer) return;
    tiltDirty = true;
    updateTiltTarget(tiltActive, tiltPointer.x, tiltPointer.y);
    startTilt();
  }

  function initTilt() {
    if (!canHoverTilt) return;
    if (tiltActive && !document.documentElement.contains(tiltActive)) {
      if (tiltRaf) { cancelAnimationFrame(tiltRaf); tiltRaf = 0; }
      tiltActive = null;
      tiltRect = null;
      tiltDirty = true;
    }
    setupTiltCards();
    if (window.__vopthTiltBound) return;
    window.__vopthTiltBound = true;
    document.addEventListener('pointermove', onTiltPointerMove, { passive: true });
    window.addEventListener('scroll', onTiltScroll, { passive: true });
    window.addEventListener('resize', onTiltResize, { passive: true });
  }

  // ======================================================================
  // 启动
  // ======================================================================
  function boot() {
    if (reduceMotion) {
      // 用户要求减少动态效果：不加任何等待态，更不需要观察
      var all = collectTargets();
      for (var i = 0; i < all.length; i++) {
        all[i].dataset.vwRevealed = '1';
        all[i].classList.remove('vw-reveal-wait');
      }
    } else {
      initObservers();
    }
    initTilt();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }

  // 图片/字体加载完，布局会变，重新兜一次底
  window.addEventListener('load', function () {
    setTimeout(failsafe, 100);
  });

  // 滚动时兜底
  window.addEventListener('scroll', onScroll, { passive: true });

  // PJAX 换页后重新扫描
  document.addEventListener('pjax:complete', function () {
    setTimeout(boot, 60);
  });
})();
