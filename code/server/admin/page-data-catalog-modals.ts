export const adminCatalogModalsScript = `
  var catalogVariantById = function (variantId) {
    var items = catalogItems();
    for (var index = 0; index < items.length; index++) if (items[index].variantId === variantId) return items[index];
    return null;
  };
  var openCatalogEditor = function (variant) {
    var data = catalogView.data;
    if (!data) return;
    var targetAccountId = state.accountId;
    var editing = Boolean(variant);
    var products = [];
    var seenProducts = {};
    catalogItems().forEach(function (item) {
      if (seenProducts[item.productId]) return;
      seenProducts[item.productId] = true;
      products.push(item);
    });
    var productOptions = '<option value="__new__">新建一个商品</option>' + products.map(function (item) {
      return '<option value="' + esc(item.productId) + '">' + esc(item.product) +
        (item.brand ? ' · ' + esc(item.brand) : '') + '</option>';
    }).join('');
    var bodyHtml = '<div class="field-grid">' +
      (editing ? '' : '<label class="field" for="catalogEditorProduct"><span class="field-label">保存到哪里</span>' +
        '<select id="catalogEditorProduct" class="select">' + productOptions + '</select>' +
        '<span class="field-hint">选已有商品会新增一条规格；选「新建一个商品」会创建新商品。</span></label>') +
      field('标准品名（必填）', 'catProduct', variant ? variant.product : '', '', '例如：鱼豆腐') +
      field('品牌', 'catBrand', variant ? variant.brand : '', '', '例如：安井') +
      field('分类', 'catCategory', variant ? variant.category : '', '', '例如：冻品') +
      field('包装规格', 'catPackaging', variant ? variant.packaging : '', '', '例如：袋装') +
      field('售卖规格', 'catFlavor', variant ? (variant.flavorOrGrade || '') : '', '', '例如：原味') +
      field('标准规格', 'catSpec', variant ? variant.specification : '', '', '例如：500g') +
      field('计价单位（可留空）', 'catUnit', variant && variant.unit !== null ? variant.unit : '', '留空表示暂缺单位，AI 会留空防算错价。', '例如：箱 / 袋 / 包') +
      field('挂牌价（元，必填）', 'catPrice', variant ? centsToYuan(variant.priceCents) : '', '必须是大于 0、最多两位小数的金额。', '例如：82.00') +
      '<label class="field" for="catStatus"><span class="field-label">销售状态</span>' +
      '<select id="catStatus" class="select"><option value="active"' +
      (!variant || variant.status === 'active' ? ' selected' : '') + '>在售</option>' +
      '<option value="discontinued"' + (variant && variant.status === 'discontinued' ? ' selected' : '') +
      '>已下架</option></select></label></div>' +
      textarea('商品俗称 / 别名（逗号或换行分隔）', 'catAliases',
        variant ? (variant.aliases || []).join('、') : '', '例如：鱼豆腐、鱼豆付', 2) +
      textarea('品牌别名（逗号或换行分隔）', 'catBrandAliases',
        variant ? (variant.brandAliases || []).join('、') : '', '例如：安井、安景', 2) +
      '<p class="modal-note">编辑会带上当前货品库版本，避免别处刚改过时覆盖。单位留空会清除为缺单位。</p>' +
      '<div class="modal-error" id="catError"></div>';
    var aliasBaseline = {
      aliases: variant ? (variant.aliases || []).join('、') : '',
      brandAliases: variant ? (variant.brandAliases || []).join('、') : ''
    };
    openModal({
      title: editing ? '编辑这条规格' : '新增货品或规格',
      bodyHtml: bodyHtml,
      confirmText: editing ? '保存这条规格' : '保存新货品',
      confirmTone: 'primary',
      onConfirm: function () {
        if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
        var errorNode = el('catError');
        var product = el('catProduct') ? el('catProduct').value.trim() : '';
        var priceText = el('catPrice') ? el('catPrice').value.trim() : '';
        var cents = parseYuanToCents(priceText);
        if (!product) {
          if (errorNode) errorNode.textContent = '请填写标准品名。';
          if (App.shakeNode) App.shakeNode(el('catProduct'));
          if (el('catProduct')) el('catProduct').focus();
          return false;
        }
        if (cents === null || cents <= 0) {
          if (errorNode) errorNode.textContent = '挂牌价必须是大于 0、最多两位小数的金额。';
          if (App.shakeNode) App.shakeNode(el('catPrice'));
          if (el('catPrice')) el('catPrice').focus();
          return false;
        }
        if (errorNode) errorNode.textContent = '';
        var unitText = el('catUnit') ? el('catUnit').value.trim() : '';
        var aliasText = el('catAliases') ? el('catAliases').value : '';
        var brandAliasText = el('catBrandAliases') ? el('catBrandAliases').value : '';
        var picked = editing ? '' : (el('catalogEditorProduct') ? el('catalogEditorProduct').value : '__new__');
        var addingToExisting = !editing && picked && picked !== '__new__';
        var body = {
          product: product,
          brand: el('catBrand') ? el('catBrand').value.trim() : '',
          category: el('catCategory') ? el('catCategory').value.trim() : '',
          packaging: el('catPackaging') ? el('catPackaging').value.trim() : '',
          flavorOrGrade: el('catFlavor') ? el('catFlavor').value.trim() : '',
          specification: el('catSpec') ? el('catSpec').value.trim() : '',
          unit: unitText ? unitText : null,
          priceCents: cents,
          status: el('catStatus') ? el('catStatus').value : 'active',
          expectedRevision: num(data.catalogRevision)
        };
        if (editing || addingToExisting) {
          if (aliasText !== aliasBaseline.aliases) body.aliases = splitList(aliasText);
          if (brandAliasText !== aliasBaseline.brandAliases) body.brandAliases = splitList(brandAliasText);
        } else {
          body.aliases = splitList(aliasText);
          body.brandAliases = splitList(brandAliasText);
        }
        var path;
        var method;
        if (editing) {
          path = accountPath(targetAccountId, '/catalog/variants/' + encodeURIComponent(variant.variantId));
          method = 'PATCH';
        } else {
          if (picked && picked !== '__new__') body.productId = picked;
          path = accountPath(targetAccountId, '/catalog/items');
          method = 'POST';
        }
        return request(path, { method: method, body: body }).then(function (saved) {
          toast(editing ? '这条规格已保存。' : '新货品已保存。', 'success');
          refreshAccountsSidebar();
          if (state.accountId !== targetAccountId) return;
          var focusId = editing ? variant.variantId : (saved && saved.item && saved.item.variantId);
          return refreshCatalogInPlace(targetAccountId, focusId);
        }, function (error) {
          var message = error.status === 409 ? '货品库已在别处更新，请关闭弹窗后刷新列表再改。' : error.message;
          if (errorNode) errorNode.textContent = message;
          throw new Error(message);
        });
      }
    });
    var picker = el('catalogEditorProduct');
    if (picker) picker.addEventListener('change', function () {
      var picked = catalogItems().filter(function (item) { return item.productId === picker.value; })[0];
      if (!picked) {
        if (el('catProduct')) el('catProduct').value = '';
        if (el('catBrand')) el('catBrand').value = '';
        if (el('catCategory')) el('catCategory').value = '';
        if (el('catPackaging')) el('catPackaging').value = '';
        if (el('catFlavor')) el('catFlavor').value = '';
        if (el('catSpec')) el('catSpec').value = '';
        if (el('catAliases')) el('catAliases').value = '';
        if (el('catBrandAliases')) el('catBrandAliases').value = '';
        aliasBaseline = { aliases: '', brandAliases: '' };
        return;
      }
      if (el('catProduct')) el('catProduct').value = picked.product;
      if (el('catBrand')) el('catBrand').value = picked.brand || '';
      if (el('catCategory')) el('catCategory').value = picked.category || '';
      if (el('catPackaging')) el('catPackaging').value = picked.packaging || '';
      if (el('catFlavor')) el('catFlavor').value = picked.flavorOrGrade || '';
      if (el('catSpec')) el('catSpec').value = '';
      var aliasesText = (picked.aliases || []).join('、');
      var brandAliasesText = (picked.brandAliases || []).join('、');
      if (el('catAliases')) el('catAliases').value = aliasesText;
      if (el('catBrandAliases')) el('catBrandAliases').value = brandAliasesText;
      aliasBaseline = { aliases: aliasesText, brandAliases: brandAliasesText };
    });
  };
  var toggleCatalogVariant = function (variant, accountId, trigger) {
    var targetAccountId = accountId || state.accountId;
    if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
    var next = variant.status === 'active' ? 'discontinued' : 'active';
    var origLabel = trigger ? trigger.textContent : '';
    if (trigger) { trigger.disabled = true; trigger.textContent = '处理中…'; }
    request(accountPath(targetAccountId, '/catalog/variants/' + encodeURIComponent(variant.variantId)), {
      method: 'PATCH',
      body: { priceCents: variant.priceCents, status: next, expectedRevision: num(catalogView.data.catalogRevision) }
    }).then(function () {
      toast(next === 'active' ? '已重新上架。' : '已快速下架。', 'success');
      refreshAccountsSidebar();
      if (state.accountId !== targetAccountId) return;
      return refreshCatalogInPlace(targetAccountId, variant.variantId).catch(function () {
        if (trigger && trigger.isConnected) { trigger.disabled = false; trigger.textContent = origLabel; }
        toast('状态已保存，但列表刷新失败，请点顶部「刷新」查看最新状态。', 'error');
      });
    }, function (error) {
      if (trigger && trigger.isConnected) { trigger.disabled = false; trigger.textContent = origLabel; }
      toast(error.status === 409 ? '货品库已在别处更新，请刷新后再操作。' : error.message, 'error');
    });
  };
  var renderCsvPreview = function (preview) {
    var box = el('catalogCsvPreview');
    if (!box) return;
    if (!preview) { box.innerHTML = ''; return; }
    var changes = [];
    (preview.priceChanges || []).forEach(function (row) {
      changes.push({ type: '改价', name: row.product + ' · ' + row.specification,
        from: moneyText(row.oldPriceCents), to: moneyText(row.newPriceCents) });
    });
    (preview.statusChanges || []).forEach(function (row) {
      changes.push({ type: '状态', name: row.product + ' · ' + row.specification,
        from: catalogStatusLabel[row.oldStatus] || row.oldStatus, to: catalogStatusLabel[row.newStatus] || row.newStatus });
    });
    (preview.unitChanges || []).forEach(function (row) {
      changes.push({ type: '单位', name: row.product + ' · ' + row.specification,
        from: row.oldUnit || '缺单位', to: row.newUnit || '缺单位' });
    });
    var errors = Array.isArray(preview.errors) ? preview.errors : [];
    var html = '<div class="csv-summary">' +
      '<span class="badge info">新增商品 ' + num(preview.addedProducts) + '</span>' +
      '<span class="badge info">新增规格 ' + num(preview.addedVariants) + '</span>' +
      '<span class="badge warn">改价 ' + num((preview.priceChanges || []).length) + ' 处</span>' +
      '<span class="badge warn">状态变更 ' + num((preview.statusChanges || []).length) + ' 处</span>' +
      '<span class="badge warn">单位变更 ' + num((preview.unitChanges || []).length) + ' 处</span>' +
      '<span class="badge neutral">无变化 ' + num(preview.unchangedCount) + ' 条</span>' +
      '<span class="badge ' + (num(preview.missingUnitCount) ? 'warn' : 'ok') + '">导入后缺单位合计 ' +
      num(preview.missingUnitCount) + '</span></div>';
    if (errors.length) {
      html += '<div class="error-list"><b>预演发现问题</b><ul>' + errors.map(function (error) {
        return '<li>' + esc(typeof error === 'string' ? error : (error.message || JSON.stringify(error))) + '</li>';
      }).join('') + '</ul></div>';
    }
    if (changes.length) {
      html += '<div class="table-wrap"><table class="compact-table"><thead><tr><th>类型</th><th>货品</th>' +
        '<th>原值</th><th>新值</th></tr></thead><tbody>' +
        changes.slice(0, 30).map(function (change) {
          return '<tr><td>' + esc(change.type) + '</td><td>' + esc(change.name) + '</td><td>' +
            esc(change.from) + '</td><td>' + esc(change.to) + '</td></tr>';
        }).join('') + '</tbody></table></div>' +
        (changes.length > 30 ? '<p class="field-hint">仅先展示前 30 条，共 ' + changes.length + ' 条变化。</p>' : '');
    } else {
      html += notice('表内货品与当前库一致，没有价格、状态或单位变化。');
    }
    html += '<p class="field-hint">只增量更新表里列出的货品，表外老货品保持不动，防止误删。</p>';
    box.innerHTML = html;
  };
  var previewCatalogCsv = function (expectedSeq) {
    var seq = expectedSeq !== undefined ? expectedSeq : ++catalogCsvSeq;
    catalogView.csv.seq = seq;
    var csv = catalogView.csv.text;
    var targetAccountId = catalogView.csv.accountId || state.accountId;
    var errorNode = el('catalogCsvError');
    var box = el('catalogCsvPreview');
    if (!csv) {
      if (errorNode) errorNode.textContent = '请先选择一个 UTF-8 编码的 .csv 文件。';
      return;
    }
    if (errorNode) errorNode.textContent = '';
    if (box) box.innerHTML = '<div class="loading-inline">正在预演差异…</div>';
    request(accountPath(targetAccountId, '/catalog/import/preview'), { method: 'POST', body: { csv: csv } })
      .then(function (preview) {
        if (seq !== catalogCsvSeq || !isCurrent('catalog', targetAccountId) || !el('catalogCsvPreview')) return;
        catalogView.csv.preview = preview;
        renderCsvPreview(preview);
      }, function (error) {
        if (seq !== catalogCsvSeq || !isCurrent('catalog', targetAccountId)) return;
        catalogView.csv.preview = null;
        var message = error.message || '预演失败，请检查 CSV 格式。';
        if (errorNode) errorNode.textContent = message;
        if (box) box.innerHTML = '<div class="error-card inline"><h2>预演没有通过</h2><p>' + esc(message) + '</p></div>';
      });
  };
  var openCatalogCsvModal = function () {
    var targetAccountId = state.accountId;
    var modalSessionSeq = ++catalogCsvSeq;
    catalogView.csv = { text: '', preview: null, accountId: targetAccountId, seq: modalSessionSeq };
    openModal({
      title: '上传 CSV 增量更新货品',
      bodyHtml: '<p>选择 UTF-8 编码的 .csv 文件。先预演差异，再确认导入。</p>' +
        '<label class="field" for="catalogCsvFile"><span class="field-label">货品 CSV 文件</span>' +
        '<input id="catalogCsvFile" class="text-input" type="file" accept=".csv,text/csv"></label>' +
        '<p class="modal-warn">仅增量更新表里列出的货品；表外老货品不动，防止误删。单个文件不超过 2 MiB。</p>' +
        '<div class="row-actions" style="margin-top:8px"><button type="button" class="btn btn-small btn-secondary" data-catalog-repreview="1">重新预演差异</button></div>' +
        '<div id="catalogCsvError" class="modal-error"></div><div id="catalogCsvPreview"></div>',
      confirmText: '确认增量导入',
      confirmTone: 'primary',
      onConfirm: function () {
        if (state.accountId !== targetAccountId || catalogView.csv.accountId !== targetAccountId) {
          throw new Error('当前查看的配送员已切换，请重新操作');
        }
        var errorNode = el('catalogCsvError');
        var preview = catalogView.csv.preview;
        if (!preview || !catalogView.csv.text) {
          if (errorNode) errorNode.textContent = '请先选择 CSV 并等预演完成。';
          toast('请先选择 CSV 并等预演完成。', 'error');
          return false;
        }
        var requestId = 'web-' + Date.now() + '-' + Math.random().toString(36).slice(2);
        return request(accountPath(targetAccountId, '/catalog/import/confirm'), {
          method: 'POST',
          body: { csv: catalogView.csv.text, previewToken: preview.previewToken, requestId: requestId }
        }).then(function () {
          toast('CSV 已增量导入，货品库已更新。', 'success');
          refreshAccountsSidebar();
          if (state.accountId !== targetAccountId) return;
          return loadCatalogView(targetAccountId);
        }, function (error) {
          var message = error.status === 409 ? '期间货品库已变动，请重新预演。' : error.message;
          if (errorNode) errorNode.textContent = message;
          throw new Error(message);
        });
      }
    });
  };
  var readCatalogCsvFile = function (input) {
    var file = input && input.files ? input.files[0] : null;
    var errorNode = el('catalogCsvError');
    var targetAccountId = catalogView.csv.accountId || state.accountId;
    var readSeq = ++catalogCsvSeq;
    catalogView.csv = { text: '', preview: null, accountId: targetAccountId, seq: readSeq };
    if (!file) return;
    if (!/\\.csv$/i.test(file.name)) {
      if (errorNode) errorNode.textContent = '请选择 .csv 文件。';
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      if (errorNode) errorNode.textContent = '文件超过 2 MiB，请拆分后再上传。';
      return;
    }
    var reader = new FileReader();
    reader.onload = function () {
      if (readSeq !== catalogCsvSeq || state.accountId !== targetAccountId || !el('catalogCsvFile')) return;
      catalogView.csv.text = String(reader.result || '');
      previewCatalogCsv(readSeq);
    };
    reader.onerror = function () {
      if (readSeq !== catalogCsvSeq || state.accountId !== targetAccountId) return;
      if (errorNode) errorNode.textContent = '文件读取失败，请确认是 UTF-8 文本。';
    };
    reader.readAsText(file, 'utf-8');
  };
`;
