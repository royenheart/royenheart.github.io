(function () {
  const root = document.getElementById('ideas-app');
  if (!root || root.dataset.ideasBound === '1') return;
  root.dataset.ideasBound = '1';

  const catalogUrl = new URL(root.dataset.catalog || '/ideas/catalog.json', location.href);
  const baseUrl = new URL('.', catalogUrl);

  const state = {
    items: [],
    medium: 'all',
    tags: new Set(),
    query: '',
    mode: 'gallery',
    expanded: new Set()
  };
  const reportCache = new Map();
  let loaded = false;
  let loading = false;

  const TAX_GROUPS = ['techStack', 'style', 'technique', 'mood'];

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (m) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m];
    });
  }

  function resolveAsset(relPath) {
    return new URL(relPath, baseUrl).href;
  }

  function copyWithFeedback(text, btn, idleLabel) {
    if (!text) return;
    const done = function () {
      btn.textContent = 'COPIED';
      setTimeout(function () { btn.textContent = idleLabel; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () {});
    }
  }

  function allTagsOf(item) {
    return [].concat(
      item.keywords.techStack || [],
      item.keywords.style || [],
      item.keywords.technique || [],
      item.keywords.mood || []
    );
  }

  function buildTaxonomyStats(items) {
    const groups = { techStack: new Map(), style: new Map(), technique: new Map(), mood: new Map() };
    for (const item of items) {
      for (const g of TAX_GROUPS) {
        for (const tag of item.keywords[g] || []) {
          if (!groups[g].has(tag)) groups[g].set(tag, []);
          groups[g].get(tag).push(item);
        }
      }
    }
    return groups;
  }

  function filteredItems() {
    const q = state.query.trim().toLowerCase();
    return state.items.filter(function (item) {
      if (state.medium !== 'all' && item.mediumKey !== state.medium) return false;
      const tags = allTagsOf(item);
      for (const req of state.tags) {
        if (!tags.includes(req)) return false;
      }
      if (q) {
        const hay = [
          item.plate, item.cardNo || '', item.cardCategory || '',
          item.title, item.subtitle, item.lookSummary || '', item.trySnippet || '',
          item.medium, item.principalStyle, item.learningFocus
        ].concat(
          tags,
          (item.palette || []).map(function (p) { return p.hex + ' ' + p.role; })
        ).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function toggleTag(tag) {
    if (state.tags.has(tag)) state.tags.delete(tag);
    else state.tags.add(tag);
    render();
  }

  function openPlateInGallery(slug) {
    state.mode = 'gallery';
    state.expanded.add(slug);
    root.querySelectorAll('.ideas-view-btn').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.mode === 'gallery'));
    });
    render();
    requestAnimationFrame(function () {
      const target = root.querySelector('[data-entry-slug="' + slug + '"]');
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  function scopeAndRewriteReport(rawHtml, item) {
    const doc = new DOMParser().parseFromString(rawHtml, 'text/html');
    const sheet = doc.querySelector('article.sheet');
    if (!sheet) return '<div class="ideas-drawer-loading">无法解析该专题报告内容，请尝试独立页打开。</div>';

    const reportAbs = new URL(item.reportUrl, baseUrl);
    const prefix = 'drawer-' + item.slug + '-';

    sheet.querySelectorAll('.calibration-strip, header.title-block, footer.sheet-footer').forEach(function (el) {
      el.remove();
    });

    sheet.querySelectorAll('[id]').forEach(function (el) {
      el.id = prefix + el.id;
    });

    sheet.querySelectorAll('a[href]').forEach(function (a) {
      const href = a.getAttribute('href');
      if (!href) return;
      if (href.startsWith('#')) {
        a.setAttribute('href', '#' + prefix + href.slice(1));
      } else if (/^\.\.\/\?tag=/.test(href)) {
        const tag = decodeURIComponent(href.replace(/^\.\.\/\?tag=/, ''));
        a.setAttribute('href', '#filter-tag');
        a.setAttribute('data-inline-filter-tag', tag);
      } else if (!/^(https?:|mailto:|data:)/i.test(href)) {
        a.setAttribute('href', new URL(href, reportAbs).href);
      }
    });

    sheet.querySelectorAll('img[src]').forEach(function (img) {
      const src = img.getAttribute('src');
      if (src && !/^(https?:|data:)/i.test(src)) {
        img.setAttribute('src', new URL(src, reportAbs).href);
      }
      img.setAttribute('loading', 'lazy');
    });

    sheet.querySelectorAll('.plate-tab[data-target]').forEach(function (btn) {
      btn.setAttribute('data-target', prefix + btn.getAttribute('data-target'));
    });

    sheet.querySelectorAll('[onclick]').forEach(function (el) {
      el.removeAttribute('onclick');
    });

    return sheet.innerHTML;
  }

  function bindDrawerInteractions(drawerBody) {
    drawerBody.querySelectorAll('.plate-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const mod = btn.closest('.mod');
        if (!mod) return;
        mod.querySelectorAll('.plate-tab').forEach(function (b) {
          b.setAttribute('aria-selected', String(b === btn));
        });
        mod.querySelectorAll('.plate-view').forEach(function (v) {
          v.classList.toggle('active', v.id === btn.dataset.target);
        });
      });
    });

    drawerBody.querySelectorAll('.prompt-tab').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const box = btn.closest('.prompt-bp');
        if (!box) return;
        const id = btn.dataset.promptTab;
        box.querySelectorAll('.prompt-tab').forEach(function (b) {
          b.setAttribute('aria-selected', String(b === btn));
        });
        box.querySelectorAll('.prompt-pane').forEach(function (p) {
          p.classList.toggle('active', p.dataset.promptPane === id);
        });
      });
    });

    drawerBody.querySelectorAll('.copy-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const box = btn.closest('.prompt-bp');
        const target = (box && box.querySelector('.prompt-pane.active .prompt-content')) ||
          (box && box.querySelector('.prompt-content'));
        if (target) copyWithFeedback(target.textContent, btn, 'COPY ACTIVE');
      });
    });

    drawerBody.querySelectorAll('.try-copy-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const span = btn.previousElementSibling;
        if (span) copyWithFeedback(span.textContent.trim(), btn, 'COPY');
      });
    });

    drawerBody.querySelectorAll('[data-inline-filter-tag]').forEach(function (a) {
      a.addEventListener('click', function (e) {
        e.preventDefault();
        toggleTag(a.getAttribute('data-inline-filter-tag'));
      });
    });
  }

  async function hydrateDrawer(entryEl, item) {
    const body = entryEl.querySelector('.ideas-drawer-body');
    if (!body || body.dataset.hydrated === '1') return;

    if (reportCache.has(item.slug)) {
      body.innerHTML = reportCache.get(item.slug);
      body.dataset.hydrated = '1';
      bindDrawerInteractions(body);
      return;
    }

    body.innerHTML = '<div class="ideas-drawer-loading">正在加载完整蓝图报告与多模式提示词…</div>';
    try {
      const res = await fetch(resolveAsset(item.reportUrl));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const html = await res.text();
      const scoped = scopeAndRewriteReport(html, item);
      reportCache.set(item.slug, scoped);
      body.innerHTML = scoped;
      body.dataset.hydrated = '1';
      bindDrawerInteractions(body);
    } catch (err) {
      body.innerHTML = '<div class="ideas-drawer-loading">加载失败，请点击右上角「独立页打开 ↗」查看完整报告。</div>';
    }
  }

  function toggleExpand(slug, entryEl, item) {
    const drawer = entryEl.querySelector('.ideas-drawer');
    const btn = entryEl.querySelector('.ideas-expand-btn');
    const isOpen = state.expanded.has(slug);
    if (isOpen) {
      state.expanded.delete(slug);
      drawer.classList.remove('open');
      btn.setAttribute('aria-expanded', 'false');
      btn.querySelector('.btn-label').textContent = '展开详细报告与多模式提示词';
    } else {
      state.expanded.add(slug);
      drawer.classList.add('open');
      btn.setAttribute('aria-expanded', 'true');
      btn.querySelector('.btn-label').textContent = '收起详细报告';
      hydrateDrawer(entryEl, item);
    }
  }

  function renderControls() {
    const mediums = [['all', '全部媒介']];
    const seen = new Set();
    for (const it of state.items) {
      if (!seen.has(it.mediumKey)) {
        seen.add(it.mediumKey);
        mediums.push([it.mediumKey, it.medium]);
      }
    }
    const mp = document.getElementById('ideas-medium-pills');
    mp.innerHTML = mediums.map(function (pair) {
      return '<button class="ideas-pill-btn" type="button" data-medium="' + escapeHtml(pair[0]) +
        '" aria-pressed="' + (state.medium === pair[0]) + '">' + escapeHtml(pair[1]) + '</button>';
    }).join('');
    mp.querySelectorAll('button').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.medium = btn.dataset.medium;
        render();
      });
    });

    const stats = buildTaxonomyStats(state.items);
    let totalUnique = 0;
    for (const g of TAX_GROUPS) {
      const entries = Array.from(stats[g].entries()).sort(function (a, b) {
        return b[1].length - a[1].length || a[0].localeCompare(b[0], 'zh');
      });
      totalUnique += entries.length;
      const cntEl = document.getElementById('ideas-cnt-' + g);
      const box = document.getElementById('ideas-cloud-' + g);
      if (cntEl) cntEl.textContent = entries.length;
      if (!box) continue;
      box.innerHTML = entries.map(function (entry) {
        const tag = entry[0];
        const list = entry[1];
        return '<button class="ideas-tag-chip" type="button" data-tag="' + escapeHtml(tag) +
          '" aria-pressed="' + state.tags.has(tag) + '">' + escapeHtml(tag) +
          '<span class="cnt">' + list.length + '</span></button>';
      }).join('');
      box.querySelectorAll('button').forEach(function (btn) {
        btn.addEventListener('click', function () { toggleTag(btn.dataset.tag); });
      });
    }

    const totalViews = state.items.reduce(function (acc, it) { return acc + (it.plateCount || 1); }, 0);
    document.getElementById('ideas-stat-plates').innerHTML = String(state.items.length).padStart(2, '0') + '<small>份专题</small>';
    document.getElementById('ideas-stat-views').innerHTML = String(totalViews).padStart(2, '0') + '<small>张标注图</small>';
    document.getElementById('ideas-stat-tags').innerHTML = String(totalUnique).padStart(2, '0') + '<small>个词条</small>';
    const filterTotal = document.getElementById('ideas-filter-total');
    if (filterTotal) filterTotal.textContent = String(totalUnique);
  }

  function renderGallery(items) {
    const listEl = document.getElementById('ideas-gallery-grid');
    const empty = document.getElementById('ideas-empty-state');
    if (!items.length) {
      listEl.innerHTML = '';
      empty.classList.add('visible');
      return;
    }
    empty.classList.remove('visible');

    listEl.innerHTML = items.map(function (it, idx) {
      const isOpen = state.expanded.has(it.slug);
      const cardNo = it.cardNo || String(idx + 1).padStart(2, '0');
      const cardCategory = it.cardCategory || (it.medium + ' · ' + it.principalStyle);
      const toneClass = it.cardTone === 'pipeline' ? 'tone-pipeline' : '';
      const swatches = (it.palette || []).map(function (p) {
        return '<span style="background:' + escapeHtml(p.hex) + '" title="' +
          escapeHtml(p.hex + ' · ' + p.role) + '">' + escapeHtml(p.hex) + '</span>';
      }).join('');

      const techChips = (it.keywords.techStack || []).map(function (t) {
        return '<button class="ideas-mini-tag is-tech ' + (state.tags.has(t) ? 'hit' : '') +
          '" type="button" data-tag="' + escapeHtml(t) + '">' + escapeHtml(t) + '</button>';
      }).join('');
      const grammarChips = [].concat(
        (it.keywords.style || []).slice(0, 2),
        (it.keywords.technique || []).slice(0, 2)
      ).map(function (t) {
        return '<button class="ideas-mini-tag ' + (state.tags.has(t) ? 'hit' : '') +
          '" type="button" data-tag="' + escapeHtml(t) + '">' + escapeHtml(t) + '</button>';
      }).join('');

      const coverHref = resolveAsset(it.cover);
      const reportHref = resolveAsset(it.reportUrl);

      return '<article class="ideas-entry" data-entry-slug="' + escapeHtml(it.slug) + '">' +
        '<div class="ideas-entry-main">' +
          '<div class="ideas-entry-media">' +
            '<button class="ideas-thumb-btn" type="button" aria-label="展开或收起 ' + escapeHtml(it.title) + ' 详细报告">' +
              '<img src="' + escapeHtml(coverHref) + '" alt="' + escapeHtml(it.title) + ' 原图标注预览" loading="lazy">' +
            '</button>' +
            '<div class="ideas-swatches" aria-label="主色板">' + swatches + '</div>' +
            '<p class="ideas-entry-src">' + escapeHtml(it.sourceSummary || '来源未确认 · 仅作视觉研究参考') + '</p>' +
          '</div>' +
          '<div class="ideas-entry-body">' +
            '<div class="ideas-entry-eyebrow">' +
              '<span class="ideas-entry-kicker">' +
                '<span class="ideas-entry-num">' + escapeHtml(cardNo) + '</span>' +
                '<span class="ideas-entry-slash">/</span>' +
                '<span class="ideas-entry-cat ' + toneClass + '">' + escapeHtml(cardCategory) + '</span>' +
              '</span>' +
              '<span class="ideas-entry-meta">' + escapeHtml(it.plate) + ' · ' + escapeHtml(it.plateCount) + ' 视图 · ' + escapeHtml(it.date) + '</span>' +
            '</div>' +
            '<h3 class="ideas-entry-title"><button class="ideas-title-trigger" type="button">' + escapeHtml(it.title) + '</button></h3>' +
            '<p class="ideas-entry-desc">' + escapeHtml(it.subtitle) + '</p>' +
            '<dl class="ideas-entry-kv">' +
              '<dt>LOOK</dt><dd>' + escapeHtml(it.lookSummary || it.learningFocus) + '</dd>' +
              '<dt>TECH</dt><dd><div class="ideas-inline-tags">' + techChips + grammarChips + '</div></dd>' +
              '<dt class="kv-try">TRY</dt><dd class="kv-try-val"><span class="ideas-try-text">' + escapeHtml(it.trySnippet || it.learningFocus) + '</span><button class="ideas-try-copy" type="button">COPY TRY</button></dd>' +
            '</dl>' +
            '<div class="ideas-entry-bar">' +
              '<button class="ideas-expand-btn" type="button" aria-expanded="' + isOpen + '">' +
                '<span class="btn-label">' + (isOpen ? '收起详细报告' : '展开详细报告与多模式提示词') + '</span>' +
                '<span class="chev" aria-hidden="true">▾</span>' +
              '</button>' +
              '<a class="ideas-standalone-link" href="' + escapeHtml(reportHref) + '" target="_blank" rel="noopener">独立页打开 ↗</a>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="ideas-drawer ' + (isOpen ? 'open' : '') + '" aria-label="' + escapeHtml(it.title) + ' 完整蓝图报告">' +
          '<div class="ideas-drawer-body"></div>' +
          '<div class="ideas-drawer-foot">' +
            '<span>' + escapeHtml(it.plate) + ' · ' + escapeHtml(it.mergedNote) + '</span>' +
            '<button class="ideas-collapse-btn" type="button">收起此报告 ▴</button>' +
          '</div>' +
        '</div>' +
      '</article>';
    }).join('');

    listEl.querySelectorAll('.ideas-entry').forEach(function (entryEl) {
      const slug = entryEl.dataset.entrySlug;
      const item = items.find(function (x) { return x.slug === slug; });
      if (!item) return;

      const onToggle = function () { toggleExpand(slug, entryEl, item); };
      entryEl.querySelector('.ideas-expand-btn').addEventListener('click', onToggle);
      entryEl.querySelector('.ideas-thumb-btn').addEventListener('click', onToggle);
      entryEl.querySelector('.ideas-title-trigger').addEventListener('click', onToggle);
      entryEl.querySelector('.ideas-collapse-btn').addEventListener('click', function () {
        if (state.expanded.has(slug)) {
          toggleExpand(slug, entryEl, item);
          entryEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      });

      const tryBtn = entryEl.querySelector('.ideas-try-copy');
      if (tryBtn) {
        tryBtn.addEventListener('click', function () {
          copyWithFeedback(item.trySnippet || item.learningFocus, tryBtn, 'COPY TRY');
        });
      }

      entryEl.querySelectorAll('.ideas-mini-tag').forEach(function (btn) {
        btn.addEventListener('click', function () { toggleTag(btn.dataset.tag); });
      });

      if (state.expanded.has(slug)) {
        hydrateDrawer(entryEl, item);
      }
    });
  }

  function renderTaxonomy(items) {
    const view = document.getElementById('ideas-taxonomy-view');
    const stats = buildTaxonomyStats(items);
    const meta = [
      ['techStack', 'TECH STACK · 风格生成与渲染技术词典', true],
      ['style', 'STYLE · 风格与流派索引', false],
      ['technique', 'GRAMMAR · 视觉表现手法词典', false],
      ['mood', 'MOOD · 情绪氛围索引', false]
    ];
    view.innerHTML = meta.map(function (triple) {
      const key = triple[0];
      const heading = triple[1];
      const isTech = triple[2];
      const entries = Array.from(stats[key].entries()).sort(function (a, b) {
        return b[1].length - a[1].length || a[0].localeCompare(b[0], 'zh');
      });
      const cards = entries.map(function (entry) {
        const tag = entry[0];
        const list = entry[1];
        const links = list.map(function (it) {
          return '<li><button type="button" data-open-slug="' + escapeHtml(it.slug) + '"><span>' +
            escapeHtml(it.title) + '</span><small>' + escapeHtml(it.plate) + '</small></button></li>';
        }).join('');
        return '<div class="ideas-tax-card"><h4>' + escapeHtml(tag) + '<span>' + list.length +
          ' PLATE(S)</span></h4><ul class="ideas-tax-links">' + links + '</ul></div>';
      }).join('');
      return '<div><h3 class="ideas-tax-group-title ' + (isTech ? 'is-tech' : '') + '">' +
        heading + ' (' + entries.length + ')</h3><div class="ideas-tax-index-grid">' + cards + '</div></div>';
    }).join('');

    view.querySelectorAll('[data-open-slug]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openPlateInGallery(btn.getAttribute('data-open-slug'));
      });
    });
  }

  function render() {
    renderControls();
    const list = filteredItems();
    const hasFilter = state.medium !== 'all' || state.tags.size > 0 || state.query.trim() !== '';
    document.getElementById('ideas-reset-btn').classList.toggle('visible', hasFilter);
    const tagTxt = state.tags.size ? ' · TAGS: [' + Array.from(state.tags).join(', ') + ']' : '';
    document.getElementById('ideas-result-summary').textContent =
      'SHOWING ' + list.length + ' / ' + state.items.length + ' PLATES' + tagTxt;

    const gEl = document.getElementById('ideas-gallery-grid');
    const tEl = document.getElementById('ideas-taxonomy-view');
    if (state.mode === 'gallery') {
      gEl.classList.remove('hidden');
      tEl.classList.remove('active');
      renderGallery(list);
    } else {
      gEl.classList.add('hidden');
      tEl.classList.add('active');
      document.getElementById('ideas-empty-state').classList.toggle('visible', list.length === 0);
      renderTaxonomy(list);
    }
  }

  document.getElementById('ideas-search-input').addEventListener('input', function (e) {
    state.query = e.target.value;
    render();
  });
  document.getElementById('ideas-reset-btn').addEventListener('click', function () {
    state.medium = 'all';
    state.tags.clear();
    state.query = '';
    document.getElementById('ideas-search-input').value = '';
    render();
  });
  root.querySelectorAll('.ideas-view-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      state.mode = btn.dataset.mode;
      root.querySelectorAll('.ideas-view-btn').forEach(function (b) {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      render();
    });
  });

  const params = new URLSearchParams(location.search);
  const initialTag = params.get('tag');
  if (initialTag) {
    state.tags.add(initialTag);
    const filterBox = document.getElementById('ideas-filter-box');
    if (filterBox) filterBox.open = true;
  }
  const initialOpen = params.get('open');
  if (initialOpen) state.expanded.add(initialOpen);

  async function init() {
    if (loading) return;
    loading = true;
    try {
      const res = await fetch(catalogUrl.href);
      if (res.ok) {
        const data = await res.json();
        state.items = data.items || [];
        loaded = true;
      }
    } catch (err) {
      state.items = [];
    } finally {
      loading = false;
    }
    render();
  }

  window.addEventListener('pageshow', function (e) {
    if (e.persisted && !loaded) {
      init();
    }
  });

  init();
})();
