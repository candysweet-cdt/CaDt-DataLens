/* CaDt-DataLens 官网脚本：全部是渐进增强，禁用脚本时页面仍可完整阅读。 */
(() => {
  'use strict';

  const root = document.documentElement;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const storage = {
    get(key) { try { return window.localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { window.localStorage.setItem(key, value); } catch (e) { /* 隐私模式下存储不可用，忽略：主题仍可在本次会话内切换 */ } },
  };

  // 深浅主题：默认浅色，选择记在本机。
  (() => {
    const btn = document.querySelector('.theme-toggle');
    if (!btn) return;
    const sync = () => {
      const dark = root.dataset.theme === 'dark';
      const label = dark ? '切换到浅色模式' : '切换到深色模式';
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-pressed', String(dark));
      btn.title = label;
    };
    btn.addEventListener('click', () => {
      root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
      storage.set('datalens-theme', root.dataset.theme);
      sync();
    });
    sync();
  })();

  // 顶部公告可关闭，并在本机记住选择（版本更新时换 key 即可重新提示）。
  (() => {
    const notice = document.getElementById('notice');
    const close = notice && notice.querySelector('.notice-close');
    if (!notice || !close) return;
    const key = 'datalens-notice-v1.4.9';
    if (storage.get(key) === '1') notice.hidden = true;
    close.addEventListener('click', () => {
      notice.hidden = true;
      storage.set(key, '1');
    });
  })();

  // 首屏下载按钮右侧的更多选项：桌面悬停展开，触屏点按切换，Esc / 点外部收起。
  (() => {
    const wrap = document.querySelector('.dl-more');
    const btn = wrap && wrap.querySelector('.dl-more-btn');
    if (!wrap || !btn) return;
    const setOpen = (open) => {
      wrap.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', String(open));
    };
    btn.addEventListener('click', () => setOpen(!wrap.classList.contains('is-open')));
    wrap.addEventListener('mouseleave', () => setOpen(false));
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) setOpen(false); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
  })();

  // 窄屏菜单：全高侧滑面板，打开时锁住正文滚动并把焦点移进去。
  // 菜单层是一个裁切溢出的全屏容器，面板在层内平移，关闭时不会把文档撑宽。
  (() => {
    const toggle = document.querySelector('.menu-toggle');
    const layer = document.getElementById('site-menu');
    const menu = layer && layer.querySelector('.mobile-menu');
    if (!toggle || !layer || !menu) return;
    const backdrop = document.createElement('div');
    backdrop.className = 'menu-backdrop';
    layer.insertBefore(backdrop, menu);
    const pageRegions = [document.getElementById('main'), document.querySelector('.footer')].filter(Boolean);
    const isOpen = () => layer.classList.contains('is-open');
    const setOpen = (open) => {
      layer.classList.toggle('is-open', open);
      root.classList.toggle('menu-open', open);
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? '关闭菜单' : '打开菜单');
      layer.inert = !open;
      pageRegions.forEach((el) => { el.inert = open; });
      if (open) {
        // 吸顶导航始终浮在菜单之上；页面停在顶部时它位于公告栏下方，留白要按它的实际底边算。
        const header = document.querySelector('.header');
        const headerBottom = header ? header.getBoundingClientRect().bottom : 0;
        menu.style.paddingTop = Math.round(headerBottom + 12) + 'px';
        const first = menu.querySelector('a');
        if (first) first.focus({ preventScroll: true });
      } else {
        toggle.focus({ preventScroll: true });
      }
    };
    toggle.addEventListener('click', () => setOpen(!isOpen()));
    backdrop.addEventListener('click', () => setOpen(false));
    menu.addEventListener('click', (e) => { if (e.target.closest('a')) setOpen(false); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen()) setOpen(false);
    });
    layer.inert = true;
  })();

  // 主张逐词点亮：把两行文字按标点切成词块，滚动到触发线时依次恢复全色。
  const taglineWords = [];
  (() => {
    const tagline = document.querySelector('[data-tagline]');
    if (!tagline) return;
    const frag = document.createDocumentFragment();
    tagline.querySelectorAll('.tagline-line').forEach((line) => {
      const text = line.textContent;
      line.textContent = '';
      const tokens = text.match(/[^，。]+[，。]?/g) || [text];
      tokens.forEach((token) => {
        const span = document.createElement('span');
        span.className = 'w';
        span.textContent = token;
        line.appendChild(span);
        taglineWords.push(span);
      });
      frag.appendChild(line);
    });
    tagline.appendChild(frag);
  })();

  // 滚动相关：导航当前项、模块渐入渐出与逐词点亮共用一个按帧节流的处理器。
  const navItems = [...document.querySelectorAll('.nav-links a[href^="#"]')]
    .map((a) => [document.getElementById(a.getAttribute('href').slice(1)), a])
    .filter(([section]) => section);
  const menuLinks = [...document.querySelectorAll('.mobile-menu a[href^="#"]')];
  const revealItems = [...document.querySelectorAll('[data-reveal]')];

  const clearReveal = () => {
    for (const el of revealItems) {
      el.style.opacity = '';
      el.style.transform = '';
    }
  };
  const updateTagline = (vh) => {
    if (!taglineWords.length) return;
    const line = vh * 0.64;
    for (const word of taglineWords) {
      const top = word.getBoundingClientRect().top;
      word.classList.toggle('is-lit', reduce.matches || top < line);
    }
  };
  const update = () => {
    ticking = false;
    const vh = window.innerHeight;
    // 导航：滚动到哪个区块，对应链接亮起下划线。
    const navLine = vh * 0.38;
    let active = null;
    for (const [section] of navItems) {
      const r = section.getBoundingClientRect();
      if (r.top <= navLine && r.bottom > navLine) active = section;
    }
    navItems.forEach(([section, a]) => a.classList.toggle('is-active', section === active));
    menuLinks.forEach((a) => {
      const section = document.getElementById(a.getAttribute('href').slice(1));
      a.classList.toggle('is-active', section === active);
    });
    if (reduce.matches) {
      clearReveal();
    } else {
      // 从底部进入时渐入并上浮，向顶部离开时渐出并下沉（与 Perch 官网同一手感）。
      for (const el of revealItems) {
        const r = el.getBoundingClientRect();
        if (r.bottom < -40 || r.top > vh + 40) {
          el.style.opacity = '';
          el.style.transform = '';
          continue;
        }
        const enter = clamp01((vh * 0.98 - r.top) / (vh * 0.42));
        const exit = clamp01((r.bottom - vh * 0.08) / (vh * 0.34));
        const p = Math.min(enter, exit);
        const y = (1 - enter) * 36 - (1 - exit) * 20;
        el.style.opacity = p.toFixed(3);
        el.style.transform = 'translate3d(0,' + y.toFixed(2) + 'px,0)';
      }
    }
    updateTagline(vh);
  };
  let ticking = false;
  const schedule = () => {
    if (!ticking) {
      ticking = true;
      window.requestAnimationFrame(update);
    }
  };
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  if (reduce.addEventListener) reduce.addEventListener('change', schedule);
  schedule();

  // 界面预览：顶部胶囊分段切换 + 横向滚动吸附轮播，两者双向同步。
  (() => {
    const track = document.querySelector('.shots');
    if (!track) return;
    const cards = [...track.querySelectorAll('.shot')];
    const segs = [...document.querySelectorAll('.seg-btn')];
    const arrows = [...document.querySelectorAll('.shot-arrow')];
    const counter = document.querySelector('.shots-count b');
    if (!cards.length || !segs.length || !arrows.length) return;
    const behavior = () => (reduce.matches ? 'auto' : 'smooth');
    const pad = () => parseFloat(getComputedStyle(track).paddingLeft) || 0;
    const gap = () => parseFloat(getComputedStyle(track).columnGap) || 0;

    const jump = (index) => {
      const i = Math.max(0, Math.min(cards.length - 1, index));
      track.scrollTo({ left: cards[i].offsetLeft - pad(), behavior: behavior() });
    };
    segs.forEach((btn) => btn.addEventListener('click', () => jump(Number(btn.dataset.index) || 0)));
    // 分段控件内的左右方向键可切换相邻项。
    segs.forEach((btn, i) => btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const next = segs[(i + (e.key === 'ArrowRight' ? 1 : -1) + segs.length) % segs.length];
      next.focus();
      jump(Number(next.dataset.index) || 0);
    }));

    const go = (dir) => {
      const step = cards[0].offsetWidth + gap();
      track.scrollBy({ left: dir * step, behavior: behavior() });
    };
    arrows.forEach((btn) => btn.addEventListener('click', () => go(Number(btn.dataset.dir) || 1)));
    track.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
    });

    let scrollTicking = false;
    const sync = () => {
      scrollTicking = false;
      const maxScroll = track.scrollWidth - track.clientWidth;
      arrows[0].disabled = track.scrollLeft <= 4;
      arrows[1].disabled = track.scrollLeft >= maxScroll - 4;
      const center = track.scrollLeft + track.clientWidth / 2;
      let best = 0;
      let bestDist = Infinity;
      cards.forEach((card, i) => {
        const dist = Math.abs(card.offsetLeft + card.offsetWidth / 2 - center);
        if (dist < bestDist) { bestDist = dist; best = i; }
      });
      // 滚到最右端时最后一张一定高亮，避免宽卡片下取到中间那张。
      if (maxScroll > 0 && track.scrollLeft >= maxScroll - 4) best = cards.length - 1;
      segs.forEach((btn, i) => {
        const active = i === best;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', String(active));
        btn.tabIndex = active ? 0 : -1;
      });
      if (counter) counter.textContent = String(best + 1);
    };
    const onScroll = () => {
      if (!scrollTicking) {
        scrollTicking = true;
        window.requestAnimationFrame(sync);
      }
    };
    track.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    sync();
  })();
})();
