export const adminCatalogScript = `
  /* ================= 模块 3：货品与价格库 ================= */

  var catalogView = {
    data: null, status: 'all', search: '', category: '',
    customers: null, queryResult: null, queryText: '', csv: { text: '', preview: null }
  };
  var catalogQuerySeq = 0;
  var catalogCsvSeq = 0;
  var catalogLoadSeq = 0;

  var autoCatalogCode = function (code) {
    return /^[MV]-[0-9a-f]{8}-[0-9a-f]{4}-/i.test(str(code));
  };
  var catalogCodeText = function (productCode, variantCode) {
    var productLabel = autoCatalogCode(productCode) ? '手工建档' : str(productCode);
    var variantLabel = autoCatalogCode(variantCode) ? '手工建档' : str(variantCode);
    if (!productLabel && !variantLabel) return '';
    if (productLabel === variantLabel && productLabel === '手工建档') return productLabel;
    return productLabel + ' / ' + variantLabel;
  };

  var catalogStatusLabel = { active: '在售', discontinued: '已下架' };
  var catalogTone = function (status) {
    if (status === 'active') return 'ok';
    if (status === 'discontinued') return 'warn';
    return 'neutral';
  };
  var catalogItems = function () {
    return catalogView.data && Array.isArray(catalogView.data.items) ? catalogView.data.items : [];
  };
  var catalogFiltered = function () {
    var search = catalogView.search.trim().toLowerCase();
    return catalogItems().filter(function (item) {
      var aliases = (item.aliases || []).concat(item.brandAliases || []);
      if (catalogView.category && item.category !== catalogView.category) return false;
      if (catalogView.status === 'missing' && item.unit !== null) return false;
      if (catalogView.status === 'active' && item.status !== 'active') return false;
      if (catalogView.status === 'discontinued' && item.status !== 'discontinued') return false;
      if (!search) return true;
      var haystack = [item.product, item.brand, item.specification, item.packaging, item.flavorOrGrade,
        item.productCode, item.variantCode, item.category].concat(aliases).join(' ').toLowerCase();
      return haystack.indexOf(search) >= 0;
    });
  };
  var unitCell = function (unit) {
    if (unit === null || unit === undefined || unit === '') return '<span class="badge warn">缺单位</span>';
    return '<span class="unit-chip">' + esc(unit) + '</span>';
  };
  var catalogRowsHtml = function (items, highlightVariantId) {
    if (!items.length) {
      var hasFilter = Boolean(catalogView.search.trim() || catalogView.category || catalogView.status !== 'all');
      return '<tr><td colspan="7" class="table-empty">' +
        (hasFilter ? '没有符合条件的货品。<button type="button" class="btn btn-small btn-secondary" style="margin-left:8px" data-catalog-reset="1">重置筛选</button>'
          : '没有符合条件的货品。') + '</td></tr>';
    }
    return items.map(function (item) {
      var aliases = (item.aliases || []).join('、');
      var brandAliases = (item.brandAliases || []).join('、');
      var sub = [item.category || '未分类'];
      if (aliases) sub.push('俗称：' + aliases);
      if (brandAliases) sub.push('品牌别名：' + brandAliases);
      var status = catalogStatusLabel[item.status] || item.status || '未知';
      var rowClass = 'catalog-row' + (item.unit === null ? ' missing-unit' : '') +
        (highlightVariantId && item.variantId === highlightVariantId ? ' is-updated' : '');
      return '<tr class="' + rowClass + '" data-catalog-row="' + esc(item.variantId) + '">' +
        '<td><span class="cell-main">' + esc(item.product) + '</span>' +
        '<span class="line-sub">' + esc(sub.join(' · ')) + '</span>' +
        '<span class="line-sub mono">' + esc(catalogCodeText(item.productCode, item.variantCode)) + '</span></td>' +
        '<td>' + esc(item.brand || '—') + '</td>' +
        '<td>' + esc(item.specification || item.packaging || '—') + '</td>' +
        '<td>' + unitCell(item.unit) + '</td>' +
        '<td class="num"><span class="money">' + moneyText(item.priceCents) + '</span></td>' +
        '<td>' + badge(status, catalogTone(item.status)) + '</td>' +
        '<td><div class="row-actions">' +
        '<button type="button" class="btn btn-small" data-catalog-edit="' + esc(item.variantId) + '">编辑</button>' +
        '<button type="button" class="btn btn-small btn-primary-outline" data-catalog-toggle="' + esc(item.variantId) + '">' +
        (item.status === 'active' ? '快速下架' : '重新上架') + '</button></div></td></tr>';
    }).join('');
  };
  var catalogEmptyRow = function () {
    return '<tr><td colspan="7" class="table-empty">当前还没有货品。点右上角「+ 新增货品」或「上传 CSV 更新」开始维护。</td></tr>';
  };
  var renderCatalogRows = function (highlightVariantId) {
    var body = el('catalogRows');
    if (!body) return;
    var allItems = catalogItems();
    var items = catalogFiltered();
    body.innerHTML = allItems.length ? catalogRowsHtml(items, highlightVariantId) : catalogEmptyRow();
    var count = el('catalogCount');
    if (count) count.textContent = '当前显示 ' + items.length + ' 条规格';
    var clearBtn = el('catalogSearchClear');
    if (clearBtn) clearBtn.classList.toggle('hidden', !catalogView.search.trim());
    Array.prototype.forEach.call(document.querySelectorAll('[data-catalog-status]'), function (node) {
      node.classList.toggle('active', node.getAttribute('data-catalog-status') === catalogView.status);
    });
  };
  var renderCatalogQuery = function () {
    var box = el('catalog-query-result');
    if (!box) return;
    var result = catalogView.queryResult;
    if (!result) { box.innerHTML = ''; return; }
    var status = result.status || 'unmatched';
    var badges = {
      active: { label: '已自动配价', tone: 'ok' },
      discontinued: { label: '已下架提醒', tone: 'warn' },
      unit_mismatch: { label: '单位对不上', tone: 'warn' },
      ambiguous: { label: '有多款待选', tone: 'warn' },
      unmatched: { label: '库外新货', tone: 'neutral' },
      external: { label: '库外新货', tone: 'neutral' }
    };
    var statusInfo = badges[status] || { label: '待核对', tone: 'neutral' };
    var source = result.priceSource ? (priceSourceLabel[result.priceSource] || '手动价') : '留空待补价';
    var priceHtml = result.priceCents === null || result.priceCents === undefined
      ? '<span class="badge warn">留空待补价</span>'
      : '<span class="money result-price">' + moneyText(result.priceCents) + '</span> ' +
        badge(source, result.priceSource === 'customer_history' || result.priceSource === 'customer_price' ? 'info' : 'ok');
    var item = result.item;
    var candidates = Array.isArray(result.candidates) ? result.candidates : [];
    if (!candidates.length && item) candidates = [item];
    var html = '<div class="result-panel"><div class="result-head">' + badge(statusInfo.label, statusInfo.tone) +
      '<div class="result-price-wrap">' + priceHtml + '</div></div>';
    html += '<p class="result-reason">' + esc(result.reason || (result.priceCents === null
      ? '库内没有可直接套用的价格，AI 会留空等你补价，不会算成 ¥0.00。'
      : result.priceSource === 'customer_price' ? '已带出这位熟客显式保存的单价。'
      : '已按当前货品库' + (result.priceSource === 'customer_history' ? '和这位熟客的历史成交价' : '') + '给出参考价。')) + '</p>';
    if (item) {
      html += '<div class="result-hit"><b>' + esc(item.product) + '</b> ' +
        esc([item.brand, item.specification].filter(Boolean).join(' · ')) + ' · ' + unitCell(item.unit) +
        '<span class="line-sub mono">' + esc(item.productCode || '') + ' / ' + esc(item.variantCode || '') + '</span></div>';
    }
    if (candidates.length > 1) {
      html += '<div class="table-wrap"><table class="compact-table"><thead><tr><th>候选货品</th><th>品牌 / 规格</th>' +
        '<th>单位</th><th class="num">挂牌价</th><th>状态</th></tr></thead><tbody>' +
        candidates.map(function (candidate) {
          return '<tr><td>' + esc(candidate.product) + '</td><td>' +
            esc([candidate.brand, candidate.specification].filter(Boolean).join(' · ') || '—') + '</td>' +
            '<td>' + unitCell(candidate.unit) + '</td><td class="num">' + moneyText(candidate.priceCents) + '</td>' +
            '<td>' + badge(catalogStatusLabel[candidate.status] || candidate.status, catalogTone(candidate.status)) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    html += '<p class="field-hint">试查只读，不会写入草稿或正式单。</p></div>';
    box.innerHTML = html;
  };
  var loadCatalogCustomers = function (accountId) {
    if (catalogView.customers) return;
    request(accountPath(accountId, '/customers')).then(function (data) {
      if (!isCurrent('catalog', accountId)) return;
      catalogView.customers = data && Array.isArray(data.customers) ? data.customers : [];
      var select = el('catalog-query-customer');
      if (!select) return;
      var selected = select.value;
      select.innerHTML = '<option value="">不模拟熟客（按库内价）</option>' +
        catalogView.customers.map(function (customer) {
          return '<option value="' + esc(customer.id) + '">' + esc(customer.name) + '</option>';
        }).join('');
      if (selected) select.value = selected;
    }, function () {
      if (isCurrent('catalog', accountId)) catalogView.customers = [];
    });
  };
  var renderCatalogOverviewInner = function (data) {
    var summary = data.summary || {};
    var missing = num(summary.missingUnitVariantCount);
    return '<div class="card-head"><div><span class="section-kicker">货品库概览</span>' +
      '<h2>' + num(summary.productCount) + ' 个商品 · ' + num(summary.variantCount) + ' 条规格</h2>' +
      '<p>' + (data.importedAt ? '最近一次 CSV 导入：' + esc(fmtTime(data.importedAt)) : '还没有导入过 CSV，可先新增单品。') +
      ' · 当前版本 ' + num(data.catalogRevision) + '</p></div>' +
      '<div class="row-actions">' +
      '<button type="button" class="btn btn-primary" data-catalog-add="1">+ 新增货品</button>' +
      '<button type="button" class="btn btn-secondary" data-catalog-upload="1">上传 CSV 更新</button>' +
      '<button type="button" class="btn btn-secondary" data-catalog-export="1">导出当前货品 CSV</button>' +
      '</div></div>' +
      '<div class="metric-grid">' +
      metric('总商品数', num(summary.productCount) + ' 个', '') +
      metric('规格总数', num(summary.variantCount) + ' 条', '') +
      metric('在售', num(summary.activeVariantCount) + ' 条', '') +
      metric('已下架', num(summary.discontinuedVariantCount) + ' 条', '') +
      metric('缺单位', missing ? '<span class="text-amber">' + missing + '</span> 条' : '0 条',
        missing ? '补齐后即可自动配价' : '单位已齐') +
      '</div>' +
      (missing ? '<div class="catalog-alert-bar"><span>有 ' + missing + ' 条货品未标计价单位，AI 会自动留空防算错价。</span>' +
        '<button type="button" class="btn btn-small btn-primary-outline" data-catalog-status="missing">只看缺单位 ›</button></div>' : '');
  };
  var renderCatalogView = function () {
    var account = current();
    if (!account || !catalogView.data) { loadCatalogView(); return; }
    var data = catalogView.data;
    var html = pageHead('货品与价格库', '维护 227+ 货品的价格、单位与上下架，支持一句话试查和 CSV 增量预演。', badge('价格底库', 'info'));
    html += '<section class="card catalog-overview" id="catalogOverview">' + renderCatalogOverviewInner(data) + '</section>';

    html += '<section class="card sandbox-card"><div class="card-head"><div><span class="section-kicker">一句话试查小沙盒</span>' +
      '<h2>模拟客户这句话，AI 会怎么认货配价</h2><p>只读演示，绝不写库；按回车即可立即试查。</p></div></div>' +
      '<div class="query-row"><label class="field grow" for="catalog-query-text"><span class="field-label">客户原话</span>' +
      '<input id="catalog-query-text" class="text-input" value="' + esc(catalogView.queryText) +
      '" placeholder="例如：安井鱼豆腐500g 2箱" autocomplete="off"></label>' +
      '<label class="field" for="catalog-query-customer"><span class="field-label">模拟某位熟客（测熟客价）</span>' +
      '<select id="catalog-query-customer" class="select"><option value="">不模拟熟客（按库内价）</option>' +
      (catalogView.customers || []).map(function (customer) {
        return '<option value="' + esc(customer.id) + '">' + esc(customer.name) + '</option>';
      }).join('') + '</select></label>' +
      '<button type="button" class="btn btn-primary" id="catalogQueryBtn" data-catalog-query="1">立即试查</button></div>' +
      '<details class="soft-details"><summary>按字段精确试查（品名 / 品牌 / 规格 / 单位）</summary>' +
      '<div class="field-grid four" style="margin-top:10px">' +
      field('品名', 'catalog-query-product', '', '', '例如：鱼豆腐') +
      field('品牌', 'catalog-query-brand', '', '', '例如：安井') +
      field('规格', 'catalog-query-spec', '', '', '例如：500g') +
      field('计价单位', 'catalog-query-unit', '', '', '例如：箱 / 袋') +
      '</div></details><div id="catalog-query-result"></div></section>';

    html += '<section class="card"><div class="card-head"><div><span class="section-kicker">货品明细</span>' +
      '<h2>宽屏货品表</h2><p id="catalogCount">当前显示 ' + catalogFiltered().length + ' 条规格</p></div></div>' +
      '<div class="filter-bar"><div class="search-wrap"><input id="catalog-search" class="text-input" value="' + esc(catalogView.search) +
      '" placeholder="搜索品名 / 品牌 / 规格 / 别名 / 货号" autocomplete="off">' +
      '<button type="button" id="catalogSearchClear" class="search-clear' + (catalogView.search.trim() ? '' : ' hidden') +
      '" data-catalog-clear-search="1" aria-label="清空搜索">×</button></div>' +
      '<select id="catalog-category" class="select"><option value="">全部分类</option>' +
      (data.categories || []).map(function (category) {
        return '<option value="' + esc(category) + '"' + (catalogView.category === category ? ' selected' : '') + '>' +
          esc(category) + '</option>';
      }).join('') + '</select>' +
      '<div class="filter-pills">' +
      [['all', '全部'], ['active', '在售'], ['discontinued', '已下架'], ['missing', '缺单位']].map(function (pair) {
        return '<button type="button" class="pill-filter' + (catalogView.status === pair[0] ? ' active' : '') +
          '" data-catalog-status="' + pair[0] + '">' + pair[1] + '</button>';
      }).join('') + '</div></div>' +
      '<div class="table-wrap catalog-table-wrap" id="catalogTableWrap"><table class="catalog-table"><thead><tr><th>标准品名</th><th>品牌</th>' +
      '<th>规格</th><th>计价单位</th><th class="num">挂牌价</th><th>状态</th><th>操作</th></tr></thead>' +
      '<tbody id="catalogRows"></tbody></table></div></section>';
    viewRoot().innerHTML = '<div class="view-stage">' + html + '</div>';
    renderCatalogRows();
    renderCatalogQuery();
    loadCatalogCustomers(account.id);
  };
  var refreshCatalogInPlace = function (accountId, highlightVariantId) {
    if (!isCurrent('catalog', accountId)) return Promise.resolve();
    var reqSeq = ++catalogLoadSeq;
    return request(accountPath(accountId, '/catalog')).then(function (data) {
      if (reqSeq !== catalogLoadSeq || !isCurrent('catalog', accountId)) return;
      catalogView.data = data;
      var overview = el('catalogOverview');
      if (overview) {
        var wrap = el('catalogTableWrap');
        var scrollTop = wrap ? wrap.scrollTop : 0;
        overview.innerHTML = renderCatalogOverviewInner(data);
        var catSelect = el('catalog-category');
        if (catSelect) {
          catSelect.innerHTML = '<option value="">全部分类</option>' + (data.categories || []).map(function (category) {
            return '<option value="' + esc(category) + '"' + (catalogView.category === category ? ' selected' : '') + '>' +
              esc(category) + '</option>';
          }).join('');
        }
        renderCatalogRows(highlightVariantId);
        if (wrap) wrap.scrollTop = scrollTop;
      } else {
        renderCatalogView();
      }
    });
  };
  var loadCatalogView = function (accountId) {
    var account = current();
    if (!account) {
      viewRoot().innerHTML = emptyCard('还没有配送员账号',
        '先到「账号与开通」生成一次性开通码，配送员开通后就能维护他的货品库。', 'accounts', '去账号与开通');
      return Promise.resolve();
    }
    var reqSeq = ++catalogLoadSeq;
    catalogQuerySeq += 1;
    catalogView.data = null;
    viewRoot().innerHTML = loading('正在读取 ' + App.accountLabel(account) + ' 的货品与价格库…');
    return request(accountPath(account.id, '/catalog')).then(function (data) {
      if (reqSeq !== catalogLoadSeq || !isCurrent('catalog', account.id)) return;
      catalogView.data = data;
      renderCatalogView();
    }, function (error) {
      if (reqSeq === catalogLoadSeq && isCurrent('catalog', account.id)) viewRoot().innerHTML = App.errorCard(error.message);
    });
  };
  views.catalog = {
    mount: function () {
      var filter = state.catalogFilter || {};
      catalogView.search = '';
      catalogView.category = '';
      catalogView.queryResult = null;
      catalogView.customers = null;
      catalogView.queryText = '';
      catalogView.status = filter.missingUnitOnly ? 'missing' : 'all';
      loadCatalogView(state.accountId);
    }
  };

  var runCatalogQuery = function () {
    var reqAccountId = state.accountId;
    var reqSeq = ++catalogQuerySeq;
    var text = el('catalog-query-text') ? el('catalog-query-text').value.trim() : '';
    var customerId = el('catalog-query-customer') ? el('catalog-query-customer').value : '';
    var body = {};
    if (text) body.query = text;
    else {
      body.product = el('catalog-query-product') ? el('catalog-query-product').value.trim() : '';
      body.brand = el('catalog-query-brand') ? el('catalog-query-brand').value.trim() : '';
      body.specification = el('catalog-query-spec') ? el('catalog-query-spec').value.trim() : '';
      body.unit = el('catalog-query-unit') ? el('catalog-query-unit').value.trim() : '';
      if (!body.product) {
        toast('请输入一句客户原话，或至少填写品名。', 'error');
        if (App.shakeNode) App.shakeNode(el('catalog-query-text'));
        if (el('catalog-query-text')) el('catalog-query-text').focus();
        return;
      }
    }
    if (customerId) body.customerId = customerId;
    var btn = el('catalogQueryBtn');
    if (btn) { btn.disabled = true; btn.textContent = '试查中…'; }
    var resultBox = el('catalog-query-result');
    if (resultBox) resultBox.innerHTML = '<div class="loading-inline"><span class="spinner" style="margin-right:6px"></span>正在按当前货品库试查…</div>';
    request(accountPath(reqAccountId, '/catalog/test-query'), { method: 'POST', body: body })
      .then(function (result) {
        if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '立即试查'; }
        if (!isCurrent('catalog') || state.accountId !== reqAccountId || reqSeq !== catalogQuerySeq) return;
        catalogView.queryResult = result;
        renderCatalogQuery();
      }, function (error) {
        if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '立即试查'; }
        if (!isCurrent('catalog') || state.accountId !== reqAccountId || reqSeq !== catalogQuerySeq) return;
        if (resultBox) resultBox.innerHTML = '<div class="error-card inline"><h2>试查没有完成</h2><p>' +
          esc(error.message) + '</p></div>';
      });
  };
`;
