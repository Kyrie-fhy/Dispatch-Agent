export const adminCustomersScript = `
  /* ================= 模块 4：熟客与叫法 ================= */

  var customersView = { data: null, search: '', prices: {}, expanded: {} };
  var filteredCustomers = function () {
    var search = customersView.search.trim().toLowerCase();
    var list = customersView.data && Array.isArray(customersView.data.customers) ? customersView.data.customers : [];
    if (!search) return list;
    return list.filter(function (customer) {
      var aliases = (customer.aliases || []).map(function (alias) { return alias.alias; }).join(' ');
      return (customer.name + ' ' + aliases).toLowerCase().indexOf(search) >= 0;
    });
  };
  var customerCardHtml = function (customer) {
    var aliases = Array.isArray(customer.aliases) ? customer.aliases : [];
    var last = customer.lastDeliveredAt ? fmtDay(customer.lastDeliveredAt) : '还没有送达记录';
    var basis = customer.lastDeliveredAtBasis === 'trip_issued_at' ? '（按出单时间）' : '';
    return '<article class="customer-card" data-customer-card="' + esc(customer.id) + '">' +
      '<div class="customer-head"><div><h3>' + esc(customer.name) + '</h3>' +
      '<span class="line-sub">历史送达 ' + num(customer.deliveredTripCount) + ' 趟 · 最近送货 ' + esc(last + basis) + '</span></div>' +
      '<div class="row-actions">' +
      '<button type="button" class="btn btn-small btn-primary-outline" data-customer-alias-add="' + esc(customer.id) +
      '" data-customer-name="' + esc(customer.name) + '">+ 加叫法</button>' +
      '<button type="button" class="btn btn-small btn-secondary" data-customer-prices="' + esc(customer.id) + '">查看历史成交价 <span class="price-chevron" aria-hidden="true">▾</span></button>' +
      '</div></div>' +
      '<div class="alias-row">' + (aliases.length ? aliases.map(function (alias) {
        return '<span class="alias-chip">' + esc(alias.alias) +
          '<button type="button" class="alias-remove" data-customer-alias-remove="' + esc(customer.id) +
          '" data-customer-alias="' + esc(alias.alias) + '" aria-label="删除叫法">×</button></span>';
      }).join('') : '<span class="muted">还没有记过口语叫法。点「+ 加叫法」补上，AI 以后录单更容易认对人。</span>') + '</div>' +
      '<div id="customerPrices-' + esc(customer.id) + '" class="customer-prices hidden"></div></article>';
  };
  var renderCustomerList = function () {
    var box = el('customerList');
    if (!box) return;
    customersView.expanded = {};
    var list = filteredCustomers();
    box.innerHTML = list.length ? list.map(customerCardHtml).join('') : notice('没有匹配的熟客。换个店名或叫法再搜。');
    var count = el('customerCount');
    if (count) count.textContent = '当前显示 ' + list.length + ' 位熟客';
    var clearBtn = el('customerSearchClear');
    if (clearBtn) clearBtn.classList.toggle('hidden', !customersView.search.trim());
  };
  var renderCustomersView = function () {
    if (!customersView.data) { loadCustomersView(); return; }
    customersView.expanded = {};
    var all = customersView.data.customers || [];
    var html = pageHead('熟客与叫法', '维护熟客的口语叫法和最近历史成交价，只影响以后录单认人。', badge('只读历史', 'info'));
    html += '<section class="card"><div class="card-head"><div><h2>熟客档案</h2>' +
      '<p>这里维护熟客口语叫法，只影响以后录单认人，绝不改动历史正式送货单。</p></div></div>' +
      '<div class="filter-bar"><div class="search-wrap"><input id="customer-search" class="text-input" value="' + esc(customersView.search) +
      '" placeholder="按店名或叫法搜索" autocomplete="off">' +
      '<button type="button" id="customerSearchClear" class="search-clear' + (customersView.search.trim() ? '' : ' hidden') +
      '" data-customer-clear-search="1" aria-label="清空搜索">×</button></div><span class="muted" id="customerCount">当前显示 ' +
      filteredCustomers().length + ' 位熟客</span></div>' +
      '<div id="customerList">' + (all.length ? filteredCustomers().map(customerCardHtml).join('') : notice('还没有熟客档案。等配送员出过正式单后，这里会自动出现。')) + '</div></section>';
    viewRoot().innerHTML = '<div class="view-stage">' + html + '</div>';
  };
  var loadCustomersView = function (accountId) {
    var account = current();
    if (!account) {
      viewRoot().innerHTML = emptyCard('还没有配送员账号',
        '先到「账号与开通」生成一次性开通码，配送员开通后就能维护熟客叫法。', 'accounts', '去账号与开通');
      return Promise.resolve();
    }
    customersView.data = null;
    viewRoot().innerHTML = loading('正在读取熟客档案与叫法…');
    return request(accountPath(account.id, '/customers')).then(function (data) {
      if (!isCurrent('customers', account.id)) return;
      customersView.data = data;
      renderCustomersView();
    }, function (error) {
      if (isCurrent('customers', account.id)) viewRoot().innerHTML = App.errorCard(error.message);
    });
  };
  views.customers = {
    mount: function () {
      customersView.search = '';
      customersView.prices = {};
      customersView.expanded = {};
      loadCustomersView(state.accountId);
    }
  };

  var pricesTableHtml = function (sales) {
    if (!sales.length) return notice('这位熟客还没有可追溯的已送达成交价。');
    var rows = sales.slice(0, 50).map(function (sale) {
      return '<tr><td>' + esc(fmtDay(sale.issuedAt)) + '</td>' +
        '<td>' + esc(sale.productName) + '<span class="line-sub">' +
        esc([sale.brand, sale.spec].filter(Boolean).join(' · ') || '—') + '</span></td>' +
        '<td>' + esc(sale.unit || '—') + '</td><td class="num">' + esc(sale.receivedQuantity) + '</td>' +
        '<td class="num"><span class="money">' + moneyText(sale.unitPriceCents) + '</span></td></tr>';
    }).join('');
    return '<div class="table-wrap"><table class="compact-table"><thead><tr><th>日期</th><th>品名 / 品牌规格</th>' +
      '<th>单位</th><th class="num">实收数量</th><th class="num">成交单价</th></tr></thead><tbody>' + rows +
      '</tbody></table></div>' + (sales.length > 50
        ? '<p class="field-hint">仅展示最近 50 条，共 ' + sales.length + ' 条已送达成交记录。</p>' : '') +
      '<p class="field-hint">AI 认熟客时会优先参考这里最近的成交单价，所以显示为「熟客价」。历史正式单只读。</p>';
  };
  var toggleCustomerPrices = function (customerId, button) {
    var targetAccountId = state.accountId;
    var box = el('customerPrices-' + customerId);
    if (!box) return;
    if (customersView.expanded[customerId]) {
      customersView.expanded[customerId] = false;
      box.classList.add('hidden');
      button.classList.remove('is-open');
      button.innerHTML = '查看历史成交价 <span class="price-chevron" aria-hidden="true">▾</span>';
      return;
    }
    customersView.expanded[customerId] = true;
    box.classList.remove('hidden');
    button.classList.add('is-open');
    button.innerHTML = '收起历史成交价 <span class="price-chevron" aria-hidden="true">▾</span>';
    if (customersView.prices[customerId]) {
      box.innerHTML = pricesTableHtml(customersView.prices[customerId]);
      return;
    }
    box.innerHTML = '<div class="loading-inline">正在读取最近历史成交价…</div>';
    request(accountPath(targetAccountId, '/customers/' + encodeURIComponent(customerId) + '/prices')).then(function (data) {
      if (!isCurrent('customers', targetAccountId)) return;
      var sales = data && Array.isArray(data.sales) ? data.sales : [];
      customersView.prices[customerId] = sales;
      var target = el('customerPrices-' + customerId);
      if (target) target.innerHTML = pricesTableHtml(sales);
    }, function (error) {
      if (!isCurrent('customers', targetAccountId)) return;
      var target = el('customerPrices-' + customerId);
      if (target) target.innerHTML = '<div class="modal-error">' + esc(error.message) + '</div>';
    });
  };
  var aliasDialog = function (customerId, customerName) {
    var targetAccountId = state.accountId;
    var flow = { customerId: customerId, conflict: null, attemptedAlias: '' };
    openModal({
      title: '给熟客加一个叫法',
      bodyHtml: '<p>给 <b>' + esc(customerName) + '</b> 加一个客户常用叫法，例如「老李」「李记」。</p>' +
        '<label class="field" for="customerAliasInput"><span class="field-label">叫法</span>' +
        '<input id="customerAliasInput" class="text-input" maxlength="200" autocomplete="off" placeholder="例如：老李">' +
        '<span class="field-hint">只影响以后录单认人，不会改历史正式送货单。</span></label>' +
        '<div id="customerAliasConflict" class="hidden"></div>' +
        '<div class="modal-error" id="customerAliasError"></div>',
      confirmText: '添加叫法',
      confirmTone: 'primary',
      onConfirm: function () {
        if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
        var input = el('customerAliasInput');
        var value = input ? input.value.trim() : '';
        var errorNode = el('customerAliasError');
        if (!value) {
          if (errorNode) errorNode.textContent = '请填写叫法。';
          return false;
        }
        if (errorNode) errorNode.textContent = '';
        var body = { customerId: customerId, alias: value };
        if (flow.conflict && flow.attemptedAlias === value) {
          var ack = el('customerAliasAck');
          if (!ack || !ack.checked) {
            if (errorNode) errorNode.textContent = '请先勾选确认，再添加这个有冲突的叫法。';
            return false;
          }
          if (flow.conflict === 'customer_name_conflict') body.allowCanonicalConflict = true;
          else body.allowRebind = true;
        } else {
          flow.conflict = null;
        }
        return request(accountPath(targetAccountId, '/customer-aliases'), { method: 'POST', body: body })
          .then(function () {
            toast('已给「' + customerName + '」加上叫法「' + value + '」。', 'success');
            if (state.accountId !== targetAccountId) return;
            return loadCustomersView(targetAccountId);
          }, function (error) {
            if (state.accountId !== targetAccountId) return false;
            if (error.status === 409 && (error.code === 'customer_alias_conflict' || error.code === 'customer_name_conflict')) {
              flow.conflict = error.code;
              flow.attemptedAlias = value;
              var box = el('customerAliasConflict');
              if (box) {
                box.classList.remove('hidden');
                box.innerHTML = '<div class="modal-warn">' +
                  esc(error.code === 'customer_name_conflict'
                    ? '这个叫法和其他熟客的正式店名相同，确认是当前这位熟客的叫法吗？'
                    : '这个叫法已经绑在另一位熟客名下，确认要强制换绑到当前熟客吗？') +
                  '</div><label class="checkbox-row"><input type="checkbox" id="customerAliasAck">' +
                  '我确认这是当前熟客的叫法，允许继续</label>';
              }
              var confirm = document.querySelector('#modalRoot [data-modal-confirm]');
              if (confirm) confirm.textContent = '确认并添加叫法';
              return false;
            }
            throw error;
          });
      }
    });
  };
  var removeAliasDialog = function (customerId, alias) {
    var targetAccountId = state.accountId;
    openModal({
      title: '删除这个叫法？',
      bodyHtml: '<p>将从熟客档案里删除叫法 <b>' + esc(alias) + '</b>。</p>' +
        '<p class="modal-note">只影响以后录单认人，历史正式送货单和已经记下的熟客关系都不会改变。</p>',
      confirmText: '删除叫法',
      confirmTone: 'danger',
      onConfirm: function () {
        if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
        return request(accountPath(targetAccountId, '/customer-aliases'), {
          method: 'DELETE', body: { customerId: customerId, alias: alias }
        }).then(function () {
          toast('已删除叫法「' + alias + '」。', 'success');
          if (state.accountId !== targetAccountId) return;
          return loadCustomersView(targetAccountId);
        });
      }
    });
  };
`;
