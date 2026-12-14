export const adminMistakesScript = `
  /* ================= 模块 5B：错题本 ================= */

  var mistakesView = { status: 'open', list: null };
  var mistakesLoadSeq = 0;
  var mistakeStatusLabel = { open: '待修复', resolved: '已修复' };
  var mistakesFilters = [['open', '待修复'], ['resolved', '已修复'], ['all', '全部']];
  var mistakeCardHtml = function (mistake) {
    var status = mistake.status === 'resolved' ? 'resolved' : 'open';
    return '<article class="mistake-card" data-mistake-card="' + esc(mistake.turnId) + '"><div class="card-head"><div><span class="badge info">' +
      esc(mistake.category) + '</span> ' + badge(mistakeStatusLabel[status], status === 'open' ? 'warn' : 'ok') +
      '<span class="line-sub">记录于 ' + esc(fmtTime(mistake.createdAt)) + '</span></div>' +
      '<div class="row-actions">' +
      '<button type="button" class="btn btn-small btn-primary-outline" data-mistake-status="' + esc(mistake.turnId) +
      '" data-mistake-next="' + (status === 'open' ? 'resolved' : 'open') + '">' +
      (status === 'open' ? '标为已修复' : '重开为待修复') + '</button>' +
      '<button type="button" class="btn btn-small" data-mistake-edit="' + esc(mistake.turnId) + '">编辑备注/期望</button>' +
      '<button type="button" class="btn btn-small" data-mistake-copy="' + esc(mistake.turnId) + '">复制脱敏 Case</button>' +
      '<button type="button" class="btn btn-small" data-mistake-download="' + esc(mistake.turnId) + '">下载 Case JSON</button>' +
      '</div></div>' +
      '<div class="quote-box"><span class="section-kicker">原始报单预览</span><p>' +
      esc(mistake.userTextPreview || '（这轮没有留下文字，可能是图片单）') + '</p>' +
      (mistake.hasImages ? badge('含图片', 'neutral') : '') + '</div>' +
      '<div class="expected-box"><span class="section-kicker">期望的正确结果</span><p>' +
      esc(mistake.expectedOutcome) + '</p></div>' +
      (mistake.note ? '<div class="note-box"><span class="section-kicker">备注</span><p>' + esc(mistake.note) + '</p></div>' : '') +
      '</article>';
  };
  var renderMistakesView = function () {
    if (!mistakesView.list) { loadMistakesView(); return; }
    var list = mistakesView.list;
    var html = pageHead('错题本', '把 AI 录错的话收进错题本，写清期望结果并导出脱敏 Case。', badge('内部复盘', 'info'));
    html += '<section class="card"><div class="card-head"><div><h2>已冻结的 AI 错题</h2>' +
      '<p>这里存放已冻结脱敏的 AI 错题，可一键复制或下载标准 Case JSON 发给总指挥回放修复。</p></div></div>' +
      '<div class="filter-bar"><div class="filter-pills">' + mistakesFilters.map(function (pair) {
        return '<button type="button" class="pill-filter' + (mistakesView.status === pair[0] ? ' active' : '') +
          '" data-mistake-filter="' + pair[0] + '">' + pair[1] + '</button>';
      }).join('') + '</div></div>' +
      '<div id="mistakesList">' + (list.length ? list.map(mistakeCardHtml).join('') : emptyCard('这个状态下的错题本还是空的',
        '去「对话质检」里把 AI 录错的回合记进来，就能在这里集中修复。')) +
      '</div></section>';
    viewRoot().innerHTML = '<div class="view-stage">' + html + '</div>';
  };
  var loadMistakesView = function (accountId) {
    var account = current();
    if (!account) {
      viewRoot().innerHTML = emptyCard('还没有配送员账号',
        '先到「账号与开通」生成一次性开通码，配送员开通后就能积累错题。', 'accounts', '去账号与开通');
      return Promise.resolve();
    }
    var reqSeq = ++mistakesLoadSeq;
    var expectedStatus = mistakesView.status;
    mistakesView.list = null;
    viewRoot().innerHTML = loading('正在读取错题本…');
    return request(accountPath(account.id, '/mistakes?status=' + encodeURIComponent(expectedStatus)))
      .then(function (data) {
        if (reqSeq !== mistakesLoadSeq || !isCurrent('mistakes', account.id) || mistakesView.status !== expectedStatus) return;
        mistakesView.list = data && Array.isArray(data.mistakes) ? data.mistakes : [];
        renderMistakesView();
      }, function (error) {
        if (reqSeq === mistakesLoadSeq && isCurrent('mistakes', account.id) && mistakesView.status === expectedStatus) {
          viewRoot().innerHTML = App.errorCard(error.message);
        }
      });
  };
  views.mistakes = {
    mount: function () {
      var filter = state.mistakesFilter || {};
      mistakesView.status = filter.status === 'resolved' ? 'resolved' : filter.status === 'all' ? 'all' : 'open';
      loadMistakesView(state.accountId);
    }
  };

  var refreshMistakesInPlace = function (accountId) {
    if (!isCurrent('mistakes', accountId)) return Promise.resolve();
    var reqSeq = ++mistakesLoadSeq;
    var expectedStatus = mistakesView.status;
    return request(accountPath(accountId, '/mistakes?status=' + encodeURIComponent(expectedStatus)))
      .then(function (data) {
        if (reqSeq !== mistakesLoadSeq || !isCurrent('mistakes', accountId) || mistakesView.status !== expectedStatus) return;
        mistakesView.list = data && Array.isArray(data.mistakes) ? data.mistakes : [];
        var listBox = el('mistakesList');
        if (listBox) {
          listBox.innerHTML = mistakesView.list.length ? mistakesView.list.map(mistakeCardHtml).join('')
            : emptyCard('这个状态下的错题本还是空的', '去「对话质检」里把 AI 录错的回合记进来，就能在这里集中修复。');
        } else {
          renderMistakesView();
        }
      });
  };
  var patchMistake = function (turnId, body, message, accountId, trigger) {
    var targetAccountId = accountId || state.accountId;
    if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
    var card = document.querySelector('[data-mistake-card="' + turnId + '"]');
    var willLeaveList = body.status && mistakesView.status !== 'all' && mistakesView.status !== body.status;
    if (trigger) trigger.disabled = true;
    return request(accountPath(targetAccountId, '/mistakes/' + encodeURIComponent(turnId)), {
      method: 'PATCH', body: body
    }).then(function () {
      toast(message, 'success');
      refreshAccountsSidebar();
      if (!isCurrent('mistakes', targetAccountId)) return;
      var runRefresh = function () {
        if (!isCurrent('mistakes', targetAccountId)) return;
        return refreshMistakesInPlace(targetAccountId).catch(function () {
          if (card && card.isConnected) card.classList.remove('is-removing');
          if (trigger && trigger.isConnected) trigger.disabled = false;
          toast('状态已保存，但列表刷新失败，请点顶部「刷新」查看。', 'error');
        });
      };
      if (card && willLeaveList && typeof window.requestAnimationFrame === 'function') {
        card.classList.add('is-removing');
        return new Promise(function (resolve) { setTimeout(resolve, 165); }).then(runRefresh);
      }
      return runRefresh();
    }, function (error) {
      if (card && card.isConnected) card.classList.remove('is-removing');
      if (trigger && trigger.isConnected) trigger.disabled = false;
      throw error;
    });
  };
  var openMistakeEdit = function (mistake) {
    var targetAccountId = state.accountId;
    var categories = ['货品认错', '漏行多行', '价格没配上', '客户认错', '语音听错', '其他'];
    openModal({
      title: '编辑错题备注与期望',
      bodyHtml: '<label class="field" for="mistakeEditCategory"><span class="field-label">错因</span>' +
        '<select id="mistakeEditCategory" class="select">' + categories.map(function (category) {
          return '<option value="' + esc(category) + '"' + (mistake.category === category ? ' selected' : '') + '>' +
            esc(category) + '</option>';
        }).join('') + '</select></label>' +
        textarea('期望的正确结果（必填）', 'mistakeEditExpected', mistake.expectedOutcome, '', 3) +
        textarea('备注（可选）', 'mistakeEditNote', mistake.note || '', '', 2) +
        '<div class="modal-error" id="mistakeEditError"></div>',
      confirmText: '保存修改',
      confirmTone: 'primary',
      onConfirm: function () {
        if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
        var expected = el('mistakeEditExpected') ? el('mistakeEditExpected').value.trim() : '';
        if (!expected) {
          var errorNode = el('mistakeEditError');
          if (errorNode) errorNode.textContent = '期望的正确结果不能为空。';
          return false;
        }
        return patchMistake(mistake.turnId, {
          category: el('mistakeEditCategory') ? el('mistakeEditCategory').value : mistake.category,
          expectedOutcome: expected,
          note: el('mistakeEditNote') ? el('mistakeEditNote').value.trim() : ''
        }, '错题已更新。', targetAccountId);
      }
    });
  };
`;
