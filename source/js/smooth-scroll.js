/**
 * 滚动阻尼（滚轮缓入）
 * ===========================================================================
 *
 *  做什么
 *    接管鼠标滚轮，把「瞬间跳一段」变成「逐帧逼近目标位置」，
 *    于是往下滑、往上滑都有一点惯性收尾，而不是硬邦邦地停住。
 *
 *  为什么不是 CSS scroll-behavior: smooth
 *    那条只影响【锚点跳转 / scrollTo() 这类程序化滚动】，
 *    对滚轮完全无效 —— 滚轮是浏览器自己处理的。要做到滚轮有阻尼，
 *    只能自己接管 wheel 事件。所以 CSS 那条也会一起加上，两者互补。
 *
 *  ⚠️ 这一段容易把页面搞坏，所以下面每一条排除都是必需的：
 *    · prefers-reduced-motion → 直接不启用（前庭敏感的人会不适）
 *    · 触摸设备（hover: none）→ 不接管，手指滑动本来就带惯性，
 *      再套一层会双重阻尼、跟手性变差
 *    · Ctrl + 滚轮 → 放行（这是缩放，不是滚动）
 *    · deltaMode !== 0 → 放行（行/页模式是键盘或特殊设备，别猜它的量纲）
 *    · 鼠标在内部可滚动区域上（代码块、侧栏列表等）→ 放行，
 *      让那个容器自己滚，否则内层容器会彻底滚不动
 *    · 键盘 / 拖动滚动条 / 锚点跳转 → 通过 scroll 事件把 target 同步回真实位置，
 *      不和阻尼动画抢 scrollTop
 *
 *  手感怎么调
 *    EASE 是「每帧向目标逼近的比例」：
 *      0.06  很黏，滑一段要等一会儿才停（有的人会觉得拖沓）
 *      0.11  默认，轻微惯性
 *      0.18  接近原生，只在快速滚动时能感觉到一点收尾
 *      0.30  几乎察觉不到
 */

(function () {
  'use strict';

  if (window.__vopthSmoothScroll) return;
  window.__vopthSmoothScroll = true;

  // ---- 排除条件：任意一条命中就不接管 --------------------------------
  var reduceMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) return;

  // 触摸设备不接管（手指滑动自带惯性）
  var coarsePointer = window.matchMedia &&
    window.matchMedia('(hover: none), (pointer: coarse)').matches;
  if (coarsePointer) return;

  var EASE = 0.11;

  var target = window.scrollY || window.pageYOffset || 0;
  var current = target;
  var running = false;
  var rafId = 0;

  function maxScroll() {
    var de = document.documentElement;
    return Math.max(0, (de.scrollHeight || 0) - window.innerHeight);
  }

  function clampY(v) {
    var m = maxScroll();
    if (v < 0) return 0;
    if (v > m) return m;
    return v;
  }

  // ⚠️ 必须显式 behavior:'instant'。
  //    custom.css 里给 html 加了 scroll-behavior:smooth（让锚点跳转顺滑），
  //    而 scrollTo(0, y) 会继承那个设置 —— 于是每一帧都各自启动一段平滑动画，
  //    叠加起来就是明显的抖动/卡顿。'instant' 让逐帧定位绕过 CSS 设置。
  function setScroll(y) {
    try {
      window.scrollTo({ top: y, left: 0, behavior: 'instant' });
    } catch (e) {
      // 老浏览器不认对象参数，退回两参数形式（此时可能受 CSS smooth 影响，
      // 但那是极老的环境，能滚就行）
      window.scrollTo(0, y);
    }
  }

  function tick() {
    var diff = target - current;

    // 足够近就吸附到位并收尾。
    // 阈值 0.5px：再小肉眼也看不出来，但会导致 rAF 一直转，白耗电。
    if (Math.abs(diff) < 0.5) {
      current = target;
      setScroll(current);
      running = false;
      rafId = 0;
      return;
    }

    current += diff * EASE;
    setScroll(current);
    rafId = window.requestAnimationFrame(tick);
  }

  function start() {
    if (running) return;
    running = true;
    rafId = window.requestAnimationFrame(tick);
  }

  /**
   * 事件目标是否处在一个「自己就能滚」的容器里。
   * 是的话必须放行 —— 否则代码块、侧栏长列表这些内层容器会被彻底锁死。
   */
  function insideScrollable(el) {
    var node = el;
    while (node && node !== document.body && node !== document.documentElement) {
      var cs = window.getComputedStyle(node);
      var oy = cs.overflowY;
      if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  window.addEventListener('wheel', function (e) {
    // 缩放放行
    if (e.ctrlKey) return;
    // 行/页模式放行（量纲不同，交给浏览器）
    if (e.deltaMode !== 0) return;
    // 内层可滚动容器放行
    if (insideScrollable(e.target)) return;

    // 不在动画中时，先把 target 对齐到真实位置 ——
    // 用户可能刚用键盘/拖动滚动条跳到别处，不对齐就会从旧位置弹回去。
    if (!running) {
      target = window.scrollY || window.pageYOffset || 0;
      current = target;
    }

    e.preventDefault();

    target = clampY(target + e.deltaY);
    start();
  }, { passive: false });

  // 键盘 / 滚动条 / 锚点跳转 / 页面被程序化滚动：
  // 只要不是我们自己引起的（running 为 false），就把 target 同步过来。
  window.addEventListener('scroll', function () {
    if (running) return;
    target = window.scrollY || window.pageYOffset || 0;
    current = target;
  }, { passive: true });

  // 页面高度变化（图片加载、内容展开）后，target 可能越界，修正一次
  window.addEventListener('resize', function () {
    target = clampY(target);
  }, { passive: true });
})();
