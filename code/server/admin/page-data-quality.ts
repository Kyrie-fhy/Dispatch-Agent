export const adminQualityScript = `
  /* ================= 模块 5A：对话质检 ================= */

  var qualityView = {
    filter: 'attention', days: '7', highlightTurnId: '', scopeId: '',
    turns: null, summary: null, fallbackTried: false
  };
  var qualityFilters = [
    ['attention', '需关注'], ['failed', '出错/中断'], ['unpriced', '没配上价'],
    ['question', '有追问/选款'], ['undone', '被撤回'], ['manual_edited', '有人工改单'], ['all', '全部回合']
  ];
  var diffFieldLabels = {
    customer: '客户', product: '品名', brand: '品牌', specification: '规格',
    unit: '单位', quantity: '数量', price: '单价'
  };
  var topRulesBarHtml = function (rules) {
    if (!Array.isArray(rules) || !rules.length) return '';
    var decisionMeta = {
      block: { label: '拦截', tone: 'bad' },
      confirm: { label: '待确认', tone: 'warn' },
      modify: { label: '已修正', tone: 'info' }
    };
    return '<div class="rule-summary-bar">' + rules.map(function (rule) {
      var meta = Object.prototype.hasOwnProperty.call(decisionMeta, rule.decision)
        ? decisionMeta[rule.decision] : { label: str(rule.decision || '规则'), tone: 'neutral' };
      return '<span class="rule-chip">' + badge(meta.label, meta.tone) +
        ' <code class="mono">' + esc(rule.ruleId) + '</code> <b class="num">× ' + num(rule.count) + '</b></span>';
    }).join('') + '</div>';
  };
  var manualDiffsHtml = function (turn) {
    var diffs = Array.isArray(turn.manualDiffs) ? turn.manualDiffs : [];
    if (!diffs.length) return '';
    var allChanges = [];
    diffs.forEach(function (diff) {
      if (diff && Array.isArray(diff.changes)) {
        diff.changes.forEach(function (change) {
          if (change && typeof change === 'object') allChanges.push(change);
        });
      }
    });
    if (!allChanges.length) return '';
    var rows = allChanges.slice(0, 10).map(function (change) {
      var prefix = [change.customer, change.product].filter(Boolean).map(esc).join(' · ');
      if (change.kind === 'edited') {
        var fieldText = (Array.isArray(change.fields) ? change.fields : []).map(function (item) {
          var label = Object.prototype.hasOwnProperty.call(diffFieldLabels, item.field)
            ? diffFieldLabels[item.field] : str(item.field || '字段');
          var before = item.before === null || item.before === undefined || item.before === '' ? '空' : str(item.before);
          var after = item.after === null || item.after === undefined || item.after === '' ? '空' : str(item.after);
          return esc(label) + '：' + esc(before) + ' → ' + esc(after);
        }).join('；');
        return '<li class="diff-change-row">' + badge('改字段', 'warn') +
          (prefix ? ' <b>' + prefix + '</b> ' : ' ') + '<span>' + (fieldText || '字段有变动') + '</span></li>';
      }
      if (change.kind === 'deleted') {
        var delQty = [change.quantity, change.unit].filter(Boolean).join(' ');
        return '<li class="diff-change-row">' + badge('删行', 'bad') +
          (prefix ? ' <b>' + prefix + '</b>' : '') + (delQty ? ' <span class="mono">' + esc(delQty) + '</span>' : '') + '</li>';
      }
      var addQty = [change.quantity, change.unit].filter(Boolean).join(' ');
      var addPrice = change.price ? ' · ¥' + esc(change.price) : '';
      return '<li class="diff-change-row">' + badge('补行', 'info') +
        (prefix ? ' <b>' + prefix + '</b>' : '') + (addQty ? ' <span class="mono">' + esc(addQty) + '</span>' : '') +
        addPrice + '</li>';
    }).join('');
    var more = allChanges.length > 10
      ? '<p class="field-hint">仅展示前 10 条变动，共 ' + allChanges.length + ' 条人工修正。</p>' : '';
    return '<div class="manual-diff-box"><div class="manual-diff-head"><b>配送员后续手动修正对照</b>' +
      '<span class="line-sub">共 ' + diffs.length + ' 次保存 · ' + allChanges.length + ' 条明细变动</span></div>' +
      '<ul class="manual-diff-list">' + rows + '</ul>' + more + '</div>';
  };
  var eventOfKinds = function (turn, kinds) {
    var events = turn.events || [];
    return events.filter(function (event) { return kinds.indexOf(event.kind) >= 0; });
  };
  var lastEvent = function (turn, kind) {
    var events = (turn.events || []).filter(function (event) { return event.kind === kind; });
    return events.length ? events[events.length - 1] : null;
  };
  function voiceEventOf(turn) {
    var events = turn.events || [];
    for (var index = 0; index < events.length; index++) {
      if (events[index].kind === 'voice_correction') return events[index];
    }
    return null;
  }
  var turnElapsed = function (turn) {
    return typeof turn.elapsedMs === 'number' && isFinite(turn.elapsedMs)
      ? (turn.elapsedMs / 1000).toFixed(1) + 's' : '—';
  };
  var turnOutcome = function (turn) {
    if (turn.status === 'failed') return { label: '出错', tone: 'bad' };
    if (turn.status === 'interrupted') return { label: '中断', tone: 'bad' };
    if (turn.status === 'running') return { label: '处理中', tone: 'warn' };
    if (turn.undone) return { label: '被撤回', tone: 'neutral' };
    if (turn.mistakeStatus) return { label: '已记错题', tone: 'info' };
    if (lastEvent(turn, 'delivery_proposal')) return { label: '现场提案', tone: 'warn' };
    if (turn.question) return { label: '有追问', tone: 'warn' };
    if (turn.unpriced) return { label: '没配上价', tone: 'warn' };
    return { label: '已更新草稿', tone: 'ok' };
  };
  var intentSummary = function (turn) {
    var delivery = lastEvent(turn, 'delivery_proposal') || lastEvent(turn, 'delivery_intent');
    var tool = lastEvent(turn, 'tool');
    var outcome = tool && tool.payload && tool.payload.result ? tool.payload.result.outcome : null;
    var lines = [];
    if (delivery) {
      lines.push('这是送货现场核对，AI 先判断要改哪家店、哪一行，再给出' + "'现场提案'" + '。');
    } else if (turn.question) {
      lines.push('AI 判断为录单或改单，但有几处需要你补充或选款。');
    } else if (turn.status === 'failed' || turn.status === 'interrupted') {
      lines.push('AI 在判断或处理途中没有完成，这一轮需要重试或排查。');
    } else {
      lines.push('AI 判断为录单 / 改单，并尝试更新当前草稿。');
    }
    if (outcome === 'questions') {
      lines.push('<span class="badge warn">需要你补充信息</span>');
    } else if (outcome === 'issues') {
      lines.push('<span class="badge warn">有几处要核对</span>');
    } else if (outcome === 'error') {
      lines.push('<span class="badge bad">工具执行出错</span>');
    }
    var plan = lastEvent(turn, 'plan');
    if (plan && plan.payload && Array.isArray(plan.payload.steps)) {
      var stepTexts = plan.payload.steps.map(function (step) { return step.text; }).filter(Boolean);
      if (stepTexts.length) lines.push('<span class="line-sub">计划：' + stepTexts.map(esc).join(' → ') + '</span>');
    }
    return lines.join(' ');
  };
  var turnDetailLines = function (turn) {
    var lines = [];
    var events = turn.events || [];
    events.forEach(function (event) {
      if (event.kind === 'change' && event.payload && Array.isArray(event.payload.lines)) {
        event.payload.lines.forEach(function (line) { lines.push(line); });
      }
      if (event.kind === 'tool' && event.payload && event.payload.result) {
        var result = event.payload.result;
        if (Array.isArray(result.lines)) result.lines.forEach(function (line) { lines.push(line); });
        if (Array.isArray(result.questions)) result.questions.forEach(function (question) {
          lines.push((question.customer ? question.customer + '：' : '') + question.text);
        });
        if (Array.isArray(result.customerLinks)) result.customerLinks.forEach(function (link) {
          lines.push('认出熟客「' + link.spoken + '」→「' + link.canonicalName + '」');
        });
      }
      if (event.kind === 'questions' && event.payload && Array.isArray(event.payload.questions)) {
        event.payload.questions.forEach(function (question) {
          lines.push((question.customer ? question.customer + '：' : '') + question.text);
        });
      }
    });
    return lines.filter(Boolean).slice(0, 20);
  };
  var rawExtractionHtml = function (turn) {
    var blocks = [];
    (turn.events || []).forEach(function (event) {
      if (event.kind !== 'tool' || !event.payload || event.payload.name !== 'import_image') return;
      var raw = event.payload.result && event.payload.result.rawExtraction;
      if (!raw || !Array.isArray(raw.operations) || !raw.operations.length) return;
      var materialId = event.payload.arguments && event.payload.arguments.materialId;
      blocks.push({ raw: raw, materialId: materialId });
    });
    if (!blocks.length) return '';
    var multi = blocks.length > 1;
    return blocks.map(function (entry) {
      var raw = entry.raw;
      var total = num(raw.operationCount) || raw.operations.length;
      var idSuffix = multi && entry.materialId ? ' · 图片 #' + String(entry.materialId).slice(0, 8) : '';
      var rows = raw.operations.map(function (op) {
        if (!op || typeof op !== 'object') return '';
        var parts = [];
        if (op.customer) parts.push('<b>' + esc(op.customer) + '</b>');
        var itemText = [op.brand, op.product, op.specification].filter(Boolean).join(' ');
        if (itemText) parts.push(esc(itemText));
        var qtyUnit = [op.quantity, op.unit].filter(Boolean).join(' ');
        if (qtyUnit) parts.push('<span class="mono">' + esc(qtyUnit) + '</span>');
        if (op.price) parts.push('<span class="muted">原图价 ' + esc(op.price) + '</span>');
        return '<li>' + (parts.join(' · ') || '<span class="muted">（空行）</span>') + '</li>';
      }).join('');
      var question = raw.question ? '<p class="field-hint">模型疑问：' + esc(raw.question) + '</p>' : '';
      var note = raw.truncated ? '<p class="field-hint">原始识别超过 64 行，仅保留前 64 行摘要。</p>' : '';
      return '<details class="soft-details raw-extract-details"><summary>原图识出 ' + total +
        ' 行（查表前原始结果' + esc(idSuffix) + '） ▸</summary>' + question +
        '<ul class="timeline-list">' + rows + '</ul>' + note + '</details>';
    }).join('');
  };
  var guardrailHtml = function (turn) {
    var lines = [];
    var decisions = [];
    (turn.events || []).forEach(function (event) {
      if (event.kind !== 'tool' || !event.payload || !event.payload.result) return;
      var result = event.payload.result;
      if (Array.isArray(result.catalog)) result.catalog.forEach(function (line) { lines.push(line); });
      if (Array.isArray(result.decisions)) result.decisions.forEach(function (item) {
        if (item && typeof item === 'object' && item.ruleId) decisions.push(item);
      });
    });
    var decisionMeta = {
      block: { label: '拦截', tone: 'bad' },
      confirm: { label: '待确认', tone: 'warn' },
      modify: { label: '已修正', tone: 'info' }
    };
    var html = '';
    if (lines.length) {
      html += '<ul class="timeline-list">' + lines.slice(0, 20).map(function (line) {
        var source = line.priceSource ? (priceSourceLabel[line.priceSource] || '手动价') : '留空待补价';
        var price = line.price === null || line.price === undefined
          ? '<span class="badge warn">留空待补价</span>' : '<span class="money">¥' + esc(line.price) + '</span>';
        var flags = badge(source, line.priceSource === 'customer_history' || line.priceSource === 'customer_price' ? 'info' : 'ok');
        if (line.status === 'discontinued') flags += badge('已下架', 'warn');
        if (line.matchMethod === 'homophone') flags += badge('同音纠偏', 'info');
        if (line.priceHint) flags += '<span class="line-sub">' + esc(line.priceHint) + '</span>';
        return '<li><b>' + esc(line.product || '未命名货品') + '</b> ' + price + ' ' + flags + '</li>';
      }).join('') + '</ul>';
    }
    if (decisions.length) {
      html += '<ul class="timeline-list decision-list">' + decisions.slice(0, 32).map(function (item) {
        var meta = decisionMeta[item.decision] || { label: str(item.decision || '规则'), tone: 'neutral' };
        return '<li>' + badge(meta.label, meta.tone) + ' <code class="mono">' + esc(item.ruleId) + '</code> ' +
          esc(item.reason || '') +
          (item.target ? '<span class="line-sub">对象：' + esc(item.target) + '</span>' : '') + '</li>';
      }).join('') + '</ul>';
    }
    if (turn.unpriced) {
      html += notice('这一轮有明细没配上价：AI 会留空等你补价，不会把价格算成 ¥0.00。', true);
    }
    if (!html) html = '<p class="muted">这一轮没有需要留空或选款的货品，草稿按正常护栏通过。</p>';
    html += rawExtractionHtml(turn);
    return html;
  };
  var techDetailsHtml = function (turn) {
    var models = (turn.events || []).filter(function (event) { return event.kind === 'model'; });
    var rows = models.map(function (event) {
      var payload = event.payload || {};
      var toolCalls = Array.isArray(payload.toolCalls) ? payload.toolCalls : [];
      var attempt = num(payload.attempt);
      var materialTag = payload.materialId ? ' · ' + esc('图片 #' + String(payload.materialId).slice(0, 8)) : '';
      return '<div class="tech-row"><b>' + esc(payload.model || '模型调用') + '</b>' +
        '<span class="line-sub">' + esc(payload.promptVersion || '—') + ' · ' + esc(payload.outcome || '—') +
        materialTag +
        (attempt > 1 ? ' · ' + esc('第 ' + attempt + ' 次尝试') : '') +
        ' · 耗时 ' + num(payload.elapsedMs) + 'ms · 输入 ' + num(payload.inputTokens) + ' Token · 输出 ' +
        num(payload.outputTokens) + ' Token</span>' +
        (toolCalls.length ? '<span class="line-sub">工具：' + toolCalls.map(function (call) {
          return esc(call.name || '工具');
        }).join('、') + '</span>' : '') + '</div>';
    }).join('');
    return '<details class="soft-details"><summary>开发者技术详情（查看原始技术报文） ▸</summary>' +
      (rows ? '<div class="tech-list">' + rows + '</div>' : '<p class="field-hint">这一轮没有记录模型调用。</p>') +
      '<pre class="prompt-text">' + esc(JSON.stringify(turn.events || [], null, 2)) + '</pre></details>';
  };
  var materialThumbsHtml = function (materials) {
    if (!materials || !materials.length) return '';
    return '<div class="chat-thumbs">' + materials.map(function (material) {
      return '<span class="chat-thumb" data-quality-material-id="' + esc(material.id) +
        '" data-quality-material-name="' + esc(material.name || '原图') + '">图片加载中…</span>';
    }).join('') + '</div>';
  };
  var fillQualityThumbs = function (root) {
    var accountId = state.accountId;
    Array.prototype.forEach.call(root.querySelectorAll('[data-quality-material-id]'), function (node) {
      var id = node.getAttribute('data-quality-material-id');
      var name = node.getAttribute('data-quality-material-name') || '原图';
      App.loadMaterialUrl(accountId, id).then(function (url) {
        if (state.accountId !== accountId) return;
        node.innerHTML = '';
        var image = document.createElement('img');
        image.src = url;
        image.alt = name;
        image.loading = 'lazy';
        image.addEventListener('click', function () { App.openLightbox(url, name); });
        node.appendChild(image);
      }, function (error) {
        node.textContent = error && error.message ? error.message : '图片加载失败';
        node.classList.add('muted');
      });
    });
  };
  var qualityCardHtml = function (turn) {
    var outcome = turnOutcome(turn);
    var voice = voiceEventOf(turn);
    var details = turnDetailLines(turn);
    var highlight = qualityView.highlightTurnId === turn.id ? ' highlight' : '';
    var html = '<article class="quality-card' + highlight + '" id="quality-turn-' + esc(turn.id) + '">' +
      '<div class="quality-head"><div class="quality-meta"><span class="cell-main">' + esc(fmtTime(turn.createdAt)) +
      '</span><span class="line-sub">耗时 ' + esc(turnElapsed(turn)) + '</span></div>' +
      '<div class="quality-badges">' + badge(outcome.label, outcome.tone) +
      (turn.manualEdited ? badge('有人工改单', 'warn') : '') +
      (turn.mistakeStatus ? badge(turn.mistakeStatus === 'open' ? '错题待修复' : '错题已修复', 'neutral') : '') +
      '</div><div class="row-actions">' +
      (turn.mistakeStatus
        ? '<button type="button" class="btn btn-small" data-nav="mistakes" data-status="' +
          (turn.mistakeStatus === 'open' ? 'open' : 'all') + '">查看错题 ›</button>'
        : '<button type="button" class="btn btn-small btn-primary-outline" data-mistake-add="' + esc(turn.id) + '">记为错题</button>') +
      '<button type="button" class="btn btn-small" data-quality-case="' + esc(turn.id) + '">复制回合 Case</button>' +
      '</div></div>';
    html += '<div class="quality-chat"><div class="chat-row user"><span class="chat-avatar">配送</span>' +
      '<div class="chat-bubble"><div class="chat-text">' +
      (str(turn.userText).trim() ? esc(turn.userText) : '<span class="muted">（这一轮没有留下文字）</span>') +
      '</div>' + materialThumbsHtml(turn.materials) + '</div></div>' +
      '<div class="chat-row assistant"><span class="chat-avatar">AI</span><div class="chat-bubble"><div class="chat-text">' +
      esc(turn.assistantText || '（这一轮没有助手回复）') + '</div></div></div></div>';
    html += '<div class="timeline-bar">' +
      '<div class="timeline-step"><span class="timeline-dot">1</span><div class="timeline-body"><b>① 收到原话</b>' +
      (voice
        ? '<div class="voice-compare"><div class="voice-side"><span class="line-sub">语音原转写</span><p>' +
          esc(voice.payload && voice.payload.rawText) + '</p></div><div class="voice-arrow">→</div>' +
          '<div class="voice-side"><span class="line-sub">纠偏后提交</span><p>' +
          esc((voice.payload && voice.payload.text) || turn.userText) + '</p></div>' +
          '<div class="voice-words">' + (Array.isArray(voice.payload && voice.payload.corrections)
            ? voice.payload.corrections.map(function (correction) {
              return '<span class="badge info">' + esc(correction.from) + ' → ' + esc(correction.to) + '</span>';
            }).join('') : '') + '</div></div>'
        : '<p class="muted">' + (str(turn.userText).trim() ? '收到并读取了这段文字。' : '这一轮主要靠图片或选项输入。') + '</p>') +
      '</div></div>' +
      '<div class="timeline-step"><span class="timeline-dot">2</span><div class="timeline-body"><b>② 判定意图</b>' +
      '<p>' + intentSummary(turn) + '</p></div></div>' +
      '<div class="timeline-step"><span class="timeline-dot">3</span><div class="timeline-body"><b>③ 拆出明细</b>' +
      (details.length ? '<ul class="timeline-list">' + details.map(function (line) {
        return '<li>' + esc(line) + '</li>';
      }).join('') + '</ul>' : '<p class="muted">这一轮没有新增或修改明细。</p>') + '</div></div>' +
      '<div class="timeline-step"><span class="timeline-dot">4</span><div class="timeline-body"><b>④ 查库/护栏结果</b>' +
      guardrailHtml(turn) + '</div></div></div>';
    html += manualDiffsHtml(turn);
    html += techDetailsHtml(turn) + '</article>';
    return html;
  };
  var renderQuality = function (accountId, turns) {
    if (!isCurrent('quality', accountId)) return;
    var topRules = qualityView.summary && Array.isArray(qualityView.summary.topRules) ? qualityView.summary.topRules : [];
    var html = pageHead('对话质检', '用 4 步人话因果故事查看 AI 每轮做了什么，技术日志统一折叠。', badge('只读排障', 'info'));
    html += '<section class="card"><div class="card-head"><div><h2>筛选要看的回合</h2>' +
      '<p>默认只显示需关注的回合；点「全部回合」可以回看所有记录。</p></div></div>' +
      '<div class="filter-bar"><div class="filter-pills">' + qualityFilters.map(function (pair) {
        return '<button type="button" class="pill-filter' + (qualityView.filter === pair[0] ? ' active' : '') +
          '" data-quality-filter="' + pair[0] + '">' + pair[1] + '</button>';
      }).join('') + '</div>' +
      '<select id="quality-days" class="select"><option value="7"' + (qualityView.days === '7' ? ' selected' : '') +
      '>近 7 天</option><option value="30"' + (qualityView.days === '30' ? ' selected' : '') +
      '>近 30 天</option><option value="all"' + (qualityView.days === 'all' ? ' selected' : '') +
      '>全部</option></select></div>' +
      topRulesBarHtml(topRules) +
      (qualityView.scopeId ? notice('已从所属趟次带入定位，会优先高亮你点的那一轮。') : '') +
      (qualityView.highlightTurnId && !turns.some(function (turn) { return turn.id === qualityView.highlightTurnId; })
        ? notice('当前筛选里没有找到要定位的那一轮，已自动切到「全部回合 / 全部时间」兜底查找。', true) : '') +
      '</section>';
    html += turns.length ? turns.map(qualityCardHtml).join('') : emptyCard('这个筛选下没有对话回合',
      '可以切到「全部回合」看看，或者换一个时间范围。');
    viewRoot().innerHTML = '<div class="view-stage">' + html + '</div>';
    fillQualityThumbs(viewRoot());
    if (qualityView.highlightTurnId) {
      setTimeout(function () {
        var node = el('quality-turn-' + qualityView.highlightTurnId);
        if (!node) return;
        node.scrollIntoView({ block: 'center', behavior: 'smooth' });
        node.classList.add('highlight');
      }, 40);
    }
  };
  var loadQuality = function (accountId) {
    var account = current();
    if (!account) {
      viewRoot().innerHTML = emptyCard('还没有配送员账号',
        '先到「账号与开通」生成一次性开通码，配送员开通后就能查看 AI 对话。', 'accounts', '去账号与开通');
      return Promise.resolve();
    }
    var filter = qualityView.filter;
    var days = qualityView.days;
    viewRoot().innerHTML = loading('正在读取最近对话与 AI 处理过程…');
    var path = accountPath(account.id, '/quality-turns?filter=' + encodeURIComponent(filter) +
      '&days=' + encodeURIComponent(days));
    return request(path).then(function (data) {
      if (!isCurrent('quality', account.id)) return;
      var turns = data && Array.isArray(data.turns) ? data.turns : [];
      qualityView.turns = turns;
      qualityView.summary = data && data.summary ? data.summary : { topRules: [] };
      var found = !qualityView.highlightTurnId || turns.some(function (turn) {
        return turn.id === qualityView.highlightTurnId;
      });
      if (!found && !qualityView.fallbackTried) {
        qualityView.fallbackTried = true;
        qualityView.filter = 'all';
        qualityView.days = 'all';
        state.qualityFilter = { filter: 'all', highlightTurnId: qualityView.highlightTurnId, scopeId: qualityView.scopeId };
        return loadQuality(account.id);
      }
      renderQuality(account.id, turns);
    }, function (error) {
      if (isCurrent('quality', account.id)) viewRoot().innerHTML = App.errorCard(error.message);
    });
  };
  views.quality = {
    mount: function () {
      var filter = state.qualityFilter || {};
      qualityView.filter = filter.filter || 'attention';
      qualityView.days = '7';
      qualityView.highlightTurnId = filter.highlightTurnId || '';
      qualityView.scopeId = filter.scopeId || '';
      qualityView.summary = null;
      qualityView.fallbackTried = false;
      loadQuality(state.accountId);
    }
  };

  var openMistakeDialog = function (turn) {
    var targetAccountId = state.accountId;
    var categories = ['货品认错', '漏行多行', '价格没配上', '客户认错', '语音听错', '其他'];
    openModal({
      title: '把这一轮记为错题',
      bodyHtml: '<p>选一个最贴近的错因，再写清楚你期望 AI 下次怎么录。记录会冻结当前内容，方便以后回放。</p>' +
        '<div class="radio-pills">' + categories.map(function (category) {
          return '<label class="radio-pill"><input type="radio" name="mistakeCategory" value="' + esc(category) + '"' +
            (category === '货品认错' ? ' checked' : '') + '> ' + esc(category) + '</label>';
        }).join('') + '</div>' +
        textarea('期望的正确结果（必填）', 'mistakeExpected', '',
          '用大白话写希望 AI 怎么录，例如：应录成安井鱼豆腐 2 箱，单价 82 元。', 3) +
        textarea('备注（可选）', 'mistakeNote', '', '补充说明，例如客户原话里还提到了什么。', 2) +
        '<label class="checkbox-row"><input type="checkbox" id="mistakeIncludeCatalog" checked> ' +
        '同时冻结当前货品库快照（推荐，方便总指挥精准回放）</label>' +
        '<div class="modal-error" id="mistakeError"></div>',
      confirmText: '保存到错题本',
      confirmTone: 'primary',
      onConfirm: function () {
        if (state.accountId !== targetAccountId) throw new Error('当前查看的配送员已切换，请重新操作');
        var picked = document.querySelector('#modalRoot input[name="mistakeCategory"]:checked');
        var expected = el('mistakeExpected') ? el('mistakeExpected').value.trim() : '';
        var errorNode = el('mistakeError');
        if (!picked) {
          if (errorNode) errorNode.textContent = '请选择一个错因。';
          return false;
        }
        if (!expected) {
          if (errorNode) errorNode.textContent = '请填写期望的正确结果。';
          return false;
        }
        if (errorNode) errorNode.textContent = '';
        return request(accountPath(targetAccountId, '/mistakes'), {
          method: 'POST',
          body: {
            turnId: turn.id,
            category: picked.value,
            expectedOutcome: expected,
            note: el('mistakeNote') ? el('mistakeNote').value.trim() : '',
            includeCatalog: el('mistakeIncludeCatalog') ? el('mistakeIncludeCatalog').checked : true
          }
        }).then(function () {
          toast('已记入错题本，可在错题本里继续处理。', 'success');
          refreshAccountsSidebar();
          if (state.accountId !== targetAccountId) return;
          return loadQuality(targetAccountId);
        });
      }
    });
  };
  var copyTurnCase = function (turnId, trigger) {
    var targetAccountId = state.accountId;
    request(accountPath(targetAccountId, '/turns/' + encodeURIComponent(turnId) + '/eval-case?catalog=1')).then(function (data) {
      if (!isCurrent('quality', targetAccountId)) return;
      copyText(JSON.stringify(data, null, 2), '已复制这一轮的回合 Case JSON（如需脱敏冻结请先点“记为错题”）。', trigger);
    }, function (error) {
      if (!isCurrent('quality', targetAccountId)) return;
      toast(error.message, 'error');
    });
  };
`;
