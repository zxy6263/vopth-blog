/* ===========================================================================
 *  侧边栏迷你终端卡片
 *  - 插在 #aside-content 里公告卡片 / 天气卡片之后；
 *  - 不依赖任何接口，纯本地循环打字，PJAX 换页后重新挂载；
 *  - 开启「减少动态效果」时直接显示静态内容。
 *  类名统一 vw-term- 前缀，样式在 css/custom.css 第 38 节。
 * ========================================================================= */
(function () {
  'use strict';

  var SCRIPTS = [
    [
      { cmd: 'whoami', out: '<span class="hl">vopth</span> <span class="dim">·</span> 写代码也写生活' },
      { cmd: 'latest', out: '<span class="acc">12-19</span> <span class="hl">把想法留在页面上</span>' },
      { cmd: 'now', out: '<span class="pink">在线</span> <span class="dim">·</span> 正在听音乐' }
    ],
    [
      { cmd: 'whoami', out: '<span class="hl">vopth</span> <span class="dim">·</span> 个人博客' },
      { cmd: 'cat /etc/status', out: '<span class="acc">online</span> <span class="dim">·</span> Hexo + Workers' },
      { cmd: 'echo $MOOD', out: '<span class="pink">平静，偶尔想折腾点新东西</span>' }
    ]
  ];

  var sleep = function (ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  };

  function reducedMotion() {
    return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function buildCard() {
    var card = document.createElement('div');
    card.className = 'card-widget vw-term-card';
    card.setAttribute('aria-label', 'vopth 终端状态卡');
    card.innerHTML = [
      '<div class="vw-term-window">',
      '  <div class="vw-term-bar">',
      '    <div class="vw-term-dots" aria-hidden="true"><i></i><i></i><i></i></div>',
      '    <div class="vw-term-title">vopth@blog: ~</div>',
      '    <div class="vw-term-status">online</div>',
      '  </div>',
      '  <div class="vw-term-screen">',
      '    <div class="vw-term-lines" data-vw-term></div>',
      '  </div>',
      '  <div class="vw-term-foot">',
      '    <span>utf-8 · ~/.vopth</span>',
      '    <span>ss 2026</span>',
      '  </div>',
      '</div>'
    ].join('');
    return card;
  }

  function renderStatic(root, lines) {
    var html = lines.map(function (line) {
      return [
        '<div class="vw-term-block">',
        '  <div class="vw-term-cmd"><span class="vw-term-prompt">$</span>' + escapeHtml(line.cmd) + '</div>',
        '  <div class="vw-term-out">' + line.out + '</div>',
        '</div>'
      ].join('');
    }).join('');

    html += '<div class="vw-term-cmd"><span class="vw-term-prompt">$</span><span class="vw-term-caret"></span></div>';
    root.innerHTML = html;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  async function play(root) {
    var card = root.closest('.vw-term-card');

    if (reducedMotion()) {
      if (card) card.classList.add('is-static');
      renderStatic(root, SCRIPTS[0]);
      return;
    }

    var run = 0;

    while (root.isConnected) {
      var lines = SCRIPTS[run % SCRIPTS.length];
      run += 1;

      root.classList.remove('is-fading');
      root.innerHTML = '';

      var alive = true;

      for (var i = 0; i < lines.length && alive; i++) {
        var line = lines[i];
        var block = document.createElement('div');
        block.className = 'vw-term-block';

        var cmd = document.createElement('div');
        cmd.className = 'vw-term-cmd';
        cmd.innerHTML = '<span class="vw-term-prompt">$</span><span class="vw-term-typed"></span><span class="vw-term-caret"></span>';
        block.appendChild(cmd);
        root.appendChild(block);

        var typed = cmd.querySelector('.vw-term-typed');
        var caret = cmd.querySelector('.vw-term-caret');

        await sleep(160);
        if (!root.isConnected) return;

        for (var j = 0; j < line.cmd.length; j++) {
          typed.textContent += line.cmd.charAt(j);
          await sleep(48 + Math.random() * 28);
          if (!root.isConnected) return;
        }

        caret.remove();
        await sleep(130);
        if (!root.isConnected) return;

        var out = document.createElement('div');
        out.className = 'vw-term-out';
        out.innerHTML = line.out;
        block.appendChild(out);

        await sleep(i === lines.length - 1 ? 2500 : 720);
        if (!root.isConnected) return;
      }

      if (!root.isConnected) return;

      var tail = document.createElement('div');
      tail.className = 'vw-term-cmd';
      tail.innerHTML = '<span class="vw-term-prompt">$</span><span class="vw-term-caret"></span>';
      root.appendChild(tail);

      await sleep(2100);
      if (!root.isConnected) return;

      root.classList.add('is-fading');
      await sleep(320);
    }
  }

  function mount() {
    var aside = document.querySelector('#aside-content');
    if (!aside) return;

    // 防重复：PJAX 回来时旧侧栏已被替换；若仍存在就复用
    var existing = aside.querySelector('.vw-term-card');
    if (existing) return;

    var card = buildCard();
    var anchor =
      aside.querySelector('.vw-wx-card') ||
      aside.querySelector('.card-announcement') ||
      aside.querySelector('.card-info');

    if (anchor && anchor.parentNode === aside) {
      aside.insertBefore(card, anchor.nextSibling);
    } else if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(card, anchor.nextSibling);
    } else {
      aside.insertBefore(card, aside.firstChild);
    }

    var root = card.querySelector('[data-vw-term]');
    if (root) {
      play(root).catch(function () {});
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }

  document.addEventListener('pjax:complete', mount, false);
})();