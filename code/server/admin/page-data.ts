import { adminCatalogScript } from './page-data-catalog';
import { adminCatalogModalsScript } from './page-data-catalog-modals';
import { adminCustomersScript } from './page-data-customers';
import { adminQualityScript } from './page-data-quality';
import { adminMistakesScript } from './page-data-mistakes';
import { adminDataEventsScript } from './page-data-events';

const adminDataSharedScript = `
(function () {
  'use strict';
  var App = window.__dispatchAdmin;
  if (!App) return;
  var state = App.state;
  var views = App.views;
  var esc = App.esc;
  var centsToYuan = App.centsToYuan;
  var moneyText = App.moneyText;
  var fmtDay = App.fmtDay;
  var fmtTime = App.fmtTime;
  var toast = App.toast;
  var copyText = App.copyText;
  var openModal = App.openModal;

  var el = function (id) { return document.getElementById(id); };
  var viewRoot = function () { return el('view'); };
  var str = function (value) { return value === null || value === undefined ? '' : String(value); };
  var num = function (value) { var parsed = Number(value); return isFinite(parsed) ? parsed : 0; };
  var isCurrent = function (section, accountId) {
    return Boolean(state.token) && state.section === section && (!accountId || state.accountId === accountId);
  };
  var accountPath = function (accountId, suffix) {
    return '/accounts/' + encodeURIComponent(accountId) + (suffix || '');
  };
  var refreshAccountsSidebar = function () {
    return App.loadAccounts().catch(function (error) {
      if (error && error.status === 401) return;
      if (typeof console !== 'undefined' && console.warn) {
        console.warn('[admin] 刷新侧栏配送员统计失败', error && error.message ? error.message : '');
      }
      if (state.token) {
        toast('操作已保存，但侧栏汇总角标刷新失败，可点顶部「刷新」同步。', 'info');
      }
    });
  };
  var badge = function (label, tone) {
    return '<span class="badge ' + (tone || 'neutral') + '">' + esc(label) + '</span>';
  };
  var notice = function (text, warn) {
    return '<div class="notice' + (warn ? ' warn' : '') + '">' + esc(text) + '</div>';
  };
  var loading = function (text) {
    return App.loadingCard ? App.loadingCard(text) : '<div class="loading-card"><span class="spinner"></span>' + esc(text || '正在加载…') + '</div>';
  };
  var emptyCard = function (title, text, nav, action) {
    return '<div class="empty-card"><h2>' + esc(title) + '</h2><p>' + esc(text) + '</p>' +
      (nav ? '<button type="button" class="btn btn-primary" data-nav="' + esc(nav) + '">' + esc(action || '去看看') + '</button>' : '') +
      '</div>';
  };
  var pageHead = function (title, description, tag) {
    return '<div class="page-head"><div><h1>' + esc(title) + '</h1><p>' + esc(description) + '</p></div>' +
      (tag ? '<div class="page-tag">' + tag + '</div>' : '') + '</div>';
  };
  var metric = function (label, valueHtml, note) {
    return '<div class="metric"><span class="metric-label">' + esc(label) + '</span>' +
      '<div class="metric-value">' + valueHtml + '</div>' +
      (note ? '<span class="metric-note">' + esc(note) + '</span>' : '') + '</div>';
  };
  var field = function (label, id, value, hint, placeholder, type) {
    return '<label class="field" for="' + esc(id) + '"><span class="field-label">' + esc(label) + '</span>' +
      '<input id="' + esc(id) + '" class="text-input" type="' + esc(type || 'text') + '" value="' + esc(value) +
      '" placeholder="' + esc(placeholder || '') + '" autocomplete="off">' +
      (hint ? '<span class="field-hint">' + esc(hint) + '</span>' : '') + '</label>';
  };
  var textarea = function (label, id, value, hint, rows) {
    return '<label class="field" for="' + esc(id) + '"><span class="field-label">' + esc(label) + '</span>' +
      '<textarea id="' + esc(id) + '" class="text-input" rows="' + num(rows || 3) + '">' + esc(value) + '</textarea>' +
      (hint ? '<span class="field-hint">' + esc(hint) + '</span>' : '') + '</label>';
  };
  var splitList = function (value) {
    var seen = {};
    return String(value || '').split(/[\\n,，、;；]+/).map(function (item) { return item.trim(); })
      .filter(function (item) {
        if (!item || seen[item]) return false;
        seen[item] = true;
        return true;
      });
  };
  var parseYuanToCents = function (value) {
    if (value === null || value === undefined) return null;
    var text = String(value).trim();
    if (!/^\\d+(?:\\.\\d{1,2})?$/.test(text)) return null;
    var parts = text.split('.');
    var fraction = (parts[1] || '') + '00';
    var cents = Number(parts[0]) * 100 + Number(fraction.slice(0, 2));
    if (!Number.isSafeInteger(cents) || cents <= 0) return null;
    return cents;
  };
  var request = function (path, opts) {
    var options = opts || {};
    var headers = { Authorization: 'Bearer ' + state.token };
    var body;
    if (options.body !== undefined && options.body !== null) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    return fetch('/admin/api' + path, {
      method: options.method || 'GET', headers: headers, body: body, cache: 'no-store'
    }).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (error) { data = null; }
        if (response.status === 401) {
          App.logout(true);
          throw new Error('口令已失效，请重新进入后台。');
        }
        if (!response.ok) {
          var failure = new Error((data && (data.message || data.error)) || ('请求失败 ' + response.status));
          failure.status = response.status;
          failure.code = data && (data.code || data.error);
          throw failure;
        }
        return data;
      });
    });
  };
  var downloadFile = function (path, filename, stillCurrent) {
    return fetch('/admin/api' + path, {
      headers: { Authorization: 'Bearer ' + state.token }, cache: 'no-store'
    }).then(function (response) {
      if (response.status === 401) {
        App.logout(true);
        throw new Error('口令已失效，请重新进入后台。');
      }
      if (!response.ok) {
        return response.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (error) { data = null; }
          throw new Error((data && (data.message || data.error)) || ('下载失败 ' + response.status));
        });
      }
      return response.blob().then(function (blob) {
        if (stillCurrent && !stillCurrent()) return;
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
        toast('已开始下载 ' + filename + '。', 'success');
      });
    });
  };

  var current = function () { return App.currentAccount(); };
  var priceSourceLabel = {
    customer_price: '熟客价', customer_history: '熟客价', catalog: '库内价', spoken: '原话价', manual: '手改价'
  };
`;

export const adminDataScript = [
  adminDataSharedScript,
  adminCatalogScript,
  adminCatalogModalsScript,
  adminCustomersScript,
  adminQualityScript,
  adminMistakesScript,
  adminDataEventsScript,
  '})();',
].join('\n') + '\n';
