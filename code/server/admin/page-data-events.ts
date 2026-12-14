export const adminDataEventsScript = `
  /* ================= 事件绑定 ================= */

  document.addEventListener('keydown', function (event) {
    if (event.isComposing || event.keyCode === 229 || event.key !== 'Enter') return;
    var target = event.target;
    if (!target || !target.id) return;
    if (['catalog-query-text', 'catalog-query-product', 'catalog-query-brand', 'catalog-query-spec', 'catalog-query-unit'].indexOf(target.id) >= 0 && isCurrent('catalog')) {
      event.preventDefault();
      runCatalogQuery();
    }
  });
  document.addEventListener('input', function (event) {
    var target = event.target;
    if (!target) return;
    if (target.id === 'catalog-search' && isCurrent('catalog')) {
      catalogView.search = target.value;
      renderCatalogRows();
    }
    if (target.id === 'catalog-query-text' && isCurrent('catalog')) {
      catalogView.queryText = target.value;
    }
    if (target.id === 'customer-search' && isCurrent('customers')) {
      customersView.search = target.value;
      renderCustomerList();
    }
  });
  document.addEventListener('change', function (event) {
    var target = event.target;
    if (!target) return;
    if (target.id === 'catalog-category' && isCurrent('catalog')) {
      catalogView.category = target.value;
      renderCatalogRows();
    }
    if (target.id === 'quality-days' && isCurrent('quality')) {
      qualityView.days = target.value;
      loadQuality(state.accountId);
    }
    if (target.id === 'catalogCsvFile') readCatalogCsvFile(target);
  });
  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!target || !target.closest) return;
    var node;
    node = target.closest('[data-catalog-status]');
    if (node && isCurrent('catalog')) {
      catalogView.status = node.getAttribute('data-catalog-status');
      renderCatalogRows();
      return;
    }
    if (target.closest('[data-catalog-clear-search]') && isCurrent('catalog')) {
      catalogView.search = '';
      var s = el('catalog-search');
      if (s) { s.value = ''; s.focus(); }
      renderCatalogRows();
      return;
    }
    if (target.closest('[data-catalog-reset]') && isCurrent('catalog')) {
      catalogView.search = '';
      catalogView.category = '';
      catalogView.status = 'all';
      var searchInput = el('catalog-search');
      if (searchInput) searchInput.value = '';
      var catSelect = el('catalog-category');
      if (catSelect) catSelect.value = '';
      renderCatalogRows();
      return;
    }
    if (target.closest('[data-customer-clear-search]') && isCurrent('customers')) {
      customersView.search = '';
      var cs = el('customer-search');
      if (cs) { cs.value = ''; cs.focus(); }
      renderCustomerList();
      return;
    }
    if (target.closest('[data-catalog-add]') && isCurrent('catalog')) {
      openCatalogEditor(null);
      return;
    }
    if (target.closest('[data-catalog-upload]') && isCurrent('catalog')) {
      openCatalogCsvModal();
      return;
    }
    if (target.closest('[data-catalog-export]') && isCurrent('catalog')) {
      var exportAccountId = state.accountId;
      downloadFile(accountPath(exportAccountId, '/catalog/export.csv'), '货品库.csv', function () {
        return isCurrent('catalog', exportAccountId);
      }).catch(function (error) {
        toast(error.message, 'error');
      });
      return;
    }
    if (target.closest('[data-catalog-repreview]') && isCurrent('catalog')) {
      previewCatalogCsv();
      return;
    }
    node = target.closest('[data-catalog-edit]');
    if (node && isCurrent('catalog')) {
      var variant = catalogVariantById(node.getAttribute('data-catalog-edit'));
      if (variant) openCatalogEditor(variant);
      return;
    }
    node = target.closest('[data-catalog-toggle]');
    if (node && isCurrent('catalog')) {
      var toggled = catalogVariantById(node.getAttribute('data-catalog-toggle'));
      var toggleAccountId = state.accountId;
      if (toggled) toggleCatalogVariant(toggled, toggleAccountId, node);
      return;
    }
    if (target.closest('[data-catalog-query]') && isCurrent('catalog')) {
      runCatalogQuery();
      return;
    }
    node = target.closest('[data-customer-alias-add]');
    if (node && isCurrent('customers')) {
      aliasDialog(node.getAttribute('data-customer-alias-add'), node.getAttribute('data-customer-name') || '这位熟客');
      return;
    }
    node = target.closest('[data-customer-alias-remove]');
    if (node && isCurrent('customers')) {
      removeAliasDialog(node.getAttribute('data-customer-alias-remove'), node.getAttribute('data-customer-alias') || '');
      return;
    }
    node = target.closest('[data-customer-prices]');
    if (node && isCurrent('customers')) {
      toggleCustomerPrices(node.getAttribute('data-customer-prices'), node);
      return;
    }
    node = target.closest('[data-quality-filter]');
    if (node && isCurrent('quality')) {
      qualityView.filter = node.getAttribute('data-quality-filter');
      qualityView.fallbackTried = false;
      state.qualityFilter = { filter: qualityView.filter, highlightTurnId: qualityView.highlightTurnId, scopeId: qualityView.scopeId };
      loadQuality(state.accountId);
      return;
    }
    node = target.closest('[data-quality-case]');
    if (node && isCurrent('quality')) {
      copyTurnCase(node.getAttribute('data-quality-case'), node);
      return;
    }
    node = target.closest('[data-mistake-add]');
    if (node && isCurrent('quality')) {
      var turn = (qualityView.turns || []).filter(function (item) {
        return item.id === node.getAttribute('data-mistake-add');
      })[0];
      if (turn) openMistakeDialog(turn);
      return;
    }
    node = target.closest('[data-mistake-filter]');
    if (node && isCurrent('mistakes')) {
      mistakesView.status = node.getAttribute('data-mistake-filter');
      state.mistakesFilter = { status: mistakesView.status };
      loadMistakesView(state.accountId);
      return;
    }
    node = target.closest('[data-mistake-status]');
    if (node && isCurrent('mistakes')) {
      var next = node.getAttribute('data-mistake-next');
      var statusAccountId = state.accountId;
      try {
        Promise.resolve(patchMistake(node.getAttribute('data-mistake-status'), { status: next },
          next === 'resolved' ? '已标为修复。' : '已重开为待修复。', statusAccountId, node)).catch(function (error) {
          toast(error && error.message ? error.message : '操作失败', 'error');
        });
      } catch (error) {
        toast(error && error.message ? error.message : '操作失败', 'error');
      }
      return;
    }
    node = target.closest('[data-mistake-edit]');
    if (node && isCurrent('mistakes')) {
      var mistake = (mistakesView.list || []).filter(function (item) {
        return item.turnId === node.getAttribute('data-mistake-edit');
      })[0];
      if (mistake) openMistakeEdit(mistake);
      return;
    }
    node = target.closest('[data-mistake-copy]');
    if (node && isCurrent('mistakes')) {
      var copyAccountId = state.accountId;
      var copyTrigger = node;
      request(accountPath(copyAccountId, '/mistakes/' + encodeURIComponent(node.getAttribute('data-mistake-copy')) + '/export'))
        .then(function (data) {
          if (!isCurrent('mistakes', copyAccountId)) return;
          copyText(JSON.stringify(data, null, 2), '已复制脱敏 Case JSON。', copyTrigger);
        }, function (error) {
          if (!isCurrent('mistakes', copyAccountId)) return;
          toast(error.message, 'error');
        });
      return;
    }
    node = target.closest('[data-mistake-download]');
    if (node && isCurrent('mistakes')) {
      var turnId = node.getAttribute('data-mistake-download');
      var downloadAccountId = state.accountId;
      downloadFile(accountPath(downloadAccountId, '/mistakes/' + encodeURIComponent(turnId) + '/export'),
        'case-' + String(turnId).slice(0, 8) + '.json', function () {
          return isCurrent('mistakes', downloadAccountId);
        }).catch(function (error) {
        toast(error.message, 'error');
      });
    }
  });
`;
