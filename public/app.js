import { el, formatInt, formatTokens, formatDuration, timeAgo, providerColor, METRIC_ICONS } from './util.js';
import { createGraph } from './graph.js';
import { createPanel } from './panel.js';

const POLL_MS = 1500;
const WINDOW_OPTIONS = [5, 30, 120, 1440];

const state = {
  data: null,
  now: Date.now(),
  windowMinutes: 30,
  search: '',
  selected: null,
  visibleSessions: [],
  paused: false,
  polling: false,
  connected: false,
  recentRequestIds: null,
  providerSignature: null,
  metrics: null,
};

const dom = {
  connectionStatus: document.getElementById('connectionStatus'),
  connectionLabel: document.getElementById('connectionLabel'),
  updatedLabel: document.getElementById('updatedLabel'),
  clockLabel: document.getElementById('clockLabel'),
  metrics: document.getElementById('metrics'),
  graphShell: document.getElementById('graphShell'),
  canvas: document.getElementById('graph'),
  tooltip: document.getElementById('nodeTooltip'),
  sidePanel: document.getElementById('sidePanel'),
  graphEmpty: document.getElementById('graphEmpty'),
  emptyTitle: document.getElementById('emptyTitle'),
  emptyText: document.getElementById('emptyText'),
  graphLegend: document.getElementById('graphLegend'),
  graphWarning: document.getElementById('graphWarning'),
  searchInput: document.getElementById('searchInput'),
  windowButtons: [...document.querySelectorAll('#windowFilter button')],
};

const graph = createGraph({
  state,
  canvas: dom.canvas,
  shell: dom.graphShell,
  tooltip: dom.tooltip,
  onSelect: (kind, id) => selectEntity(kind, id),
  onClearSelection: () => clearSelection(),
});

const panel = createPanel({
  container: dom.sidePanel,
  state,
  onSelectSession: (id) => selectSession(id),
  onSelectProvider: (id) => selectEntity('provider', id),
  onBack: () => clearSelection(),
});

function nodeIdFor(type, id) {
  return `${type === 'provider' ? 'p' : 's'}:${id}`;
}

function selectEntity(type, id) {
  state.selected = { type, id };
  panel.render();
  graph.ensureVisible(nodeIdFor(type, id));
}

function selectSession(sessionId) {
  const data = state.data;
  if (!data) return;
  const session = (data.sessions || []).find((item) => item.id === sessionId);
  if (!session) {
    selectEntity('provider', data.rerouterProviderId || 'tokenrouter-pool');
    return;
  }

  let windowChanged = false;
  if (session.updatedAt && !session.busy && !(session.activeRequestCount > 0)) {
    const ageMinutes = (state.now - session.updatedAt) / 60_000;
    if (ageMinutes > state.windowMinutes) {
      const next = WINDOW_OPTIONS.find((minutes) => minutes >= ageMinutes) || 1440;
      if (next !== state.windowMinutes) {
        state.windowMinutes = next;
        syncWindowButtons();
        windowChanged = true;
      }
    }
  }

  state.selected = { type: 'session', id: sessionId };
  if (windowChanged) {
    computeVisibleSessions();
    updateMetrics();
    graph.syncLayout();
    graph.fit(true);
  }
  panel.render();
  graph.ensureVisible(nodeIdFor('session', sessionId));
}

function clearSelection() {
  if (!state.selected) return;
  state.selected = null;
  graph.clearHover();
  panel.render();
}

function computeVisibleSessions() {
  const data = state.data;
  if (!data) {
    state.visibleSessions = [];
    return;
  }
  const windowMs = state.windowMinutes * 60_000;
  const activeSessionIds = new Set(
    (data.requests?.active || []).map((request) => request.sessionId).filter(Boolean),
  );
  state.visibleSessions = (data.sessions || [])
    .filter((session) => {
      if (session.archivedAt) return false;
      if (session.busy || session.activeRequestCount > 0 || activeSessionIds.has(session.id)) return true;
      return Boolean(session.updatedAt) && state.now - session.updatedAt <= windowMs;
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/* ---------- Metrics ---------- */

const METRIC_DEFS = [
  { key: 'sessions', label: 'Сессии в окне', accent: '#38bdf8', icon: 'sessions' },
  { key: 'providers', label: 'Провайдеры', accent: '#a78bfa', icon: 'providers' },
  { key: 'requests', label: 'Запросы Rerouter', accent: '#34d399', icon: 'requests' },
  { key: 'active', label: 'Активные запросы', accent: '#fbbf24', icon: 'active' },
  { key: 'tokens', label: 'Токены в окне', accent: '#f472b6', icon: 'tokens' },
];

function initMetrics() {
  state.metrics = {};
  const cards = METRIC_DEFS.map((def) => {
    const valueEl = el('div', { class: 'metric-value mono' }, '—');
    const subEl = el('div', { class: 'metric-sub' }, '—');
    const iconEl = el('div', { class: 'metric-icon', 'aria-hidden': 'true' });
    iconEl.innerHTML = METRIC_ICONS[def.icon] || '';
    const card = el(
      'div',
      { class: 'metric-card glass', style: { '--accent': def.accent } },
      iconEl,
      el(
        'div',
        { class: 'metric-copy' },
        el('div', { class: 'metric-label' }, def.label),
        el('div', { class: 'metric-value-row' }, valueEl, subEl),
      ),
    );
    state.metrics[def.key] = { valueEl, subEl };
    return card;
  });
  dom.metrics.replaceChildren(...cards);
}

function setMetric(key, value, sub) {
  const ref = state.metrics?.[key];
  if (!ref) return;
  ref.valueEl.textContent = value;
  ref.subEl.textContent = sub;
  ref.subEl.title = sub;
}

function updateMetrics() {
  const data = state.data;
  if (!data || !state.metrics) return;
  const visible = state.visibleSessions;
  const busy = visible.filter((session) => session.busy).length;
  const subagents = visible.filter((session) => session.isSubagent).length;
  const providers = data.providers || [];
  const configured = providers.filter((provider) => provider.type === 'configured' || provider.type === 'rerouter').length;
  const discovered = providers.filter((provider) => provider.type === 'discovered' || provider.type === 'builtin').length;
  const stats = data.proxy?.stats || {};
  const active = data.requests?.active || [];
  const activeSessions = new Set(active.map((request) => request.sessionId).filter(Boolean)).size;
  const tokens = visible.reduce(
    (acc, session) => {
      acc.total += session.tokens?.total || 0;
      acc.input += session.tokens?.input || 0;
      acc.output += session.tokens?.output || 0;
      return acc;
    },
    { total: 0, input: 0, output: 0 },
  );

  setMetric('sessions', formatInt(visible.length), `${busy} в работе · ${subagents} суб.`);
  setMetric('providers', formatInt(providers.length), `${configured} в конфиге · ${discovered} найдено`);
  setMetric('requests', formatInt(stats.requests || 0), `${formatInt(stats.completed || 0)} ок · ${formatInt(stats.failed || 0)} ош.`);
  setMetric('active', formatInt(active.length), active.length ? `в ${activeSessions} сессиях` : 'очередь пуста');
  setMetric(
    'tokens',
    formatTokens(tokens.total),
    `${formatTokens(tokens.input)} вход · ${formatTokens(tokens.output)} выход`,
  );
}

/* ---------- Legend / warnings / chrome ---------- */

function updateLegend() {
  const data = state.data;
  if (!data) return;
  const items = [];
  for (const provider of data.providers || []) {
    const color = providerColor(provider.id);
    items.push(el(
      'span',
      { class: 'legend-item' },
      el('span', { class: 'legend-dot', style: { '--legend-color': color } }),
      provider.name || provider.id,
    ));
  }
  items.push(el('span', { class: 'legend-sep' }));
  items.push(el('span', { class: 'legend-item' }, el('span', { class: 'legend-session' }), 'сессия'));
  items.push(el('span', { class: 'legend-item' }, el('span', { class: 'legend-sub' }), 'субагент'));
  dom.graphLegend.replaceChildren(...items);
}

function updateWarnings() {
  const data = state.data;
  const warnings = [...(data?.warnings || [])];
  if (data?.sources?.database === 'missing') {
    warnings.push('База сессий OpenCode не найдена — показаны только провайдеры и трафик Rerouter.');
  }
  dom.graphWarning.hidden = warnings.length === 0;
  dom.graphWarning.textContent = warnings.join(' · ');
}

function updateEmptyState() {
  const data = state.data;
  if (!data) {
    dom.graphEmpty.classList.remove('is-hidden');
    dom.emptyTitle.textContent = 'Загрузка графа…';
    dom.emptyText.textContent = 'Читаем сессии OpenCode и состояние Rerouter';
    return;
  }
  const hasNodes = state.visibleSessions.length > 0 || (data.providers || []).length > 0;
  dom.graphEmpty.classList.toggle('is-hidden', hasNodes);
  if (!hasNodes) {
    dom.emptyTitle.textContent = 'Пока пусто';
    dom.emptyText.textContent = 'Запусти сессию в OpenCode или добавь провайдера — узлы появятся автоматически.';
  }
}

function setConnection(online) {
  state.connected = online;
  dom.connectionStatus.dataset.state = online ? 'online' : 'offline';
  dom.connectionLabel.textContent = online ? 'Онлайн' : 'Нет связи с Rerouter';
}

function updateClock() {
  dom.clockLabel.textContent = new Date().toLocaleTimeString('ru-RU', { hour12: false });
  if (state.data?.generatedAt) {
    const age = Date.now() - state.data.generatedAt;
    dom.updatedLabel.textContent = age < 2500
      ? 'Обновлено только что'
      : `Обновлено ${timeAgo(state.data.generatedAt)}`;
  }
}

/* ---------- Polling ---------- */

async function poll() {
  if (state.polling) return;
  state.polling = true;
  try {
    const res = await fetch('/dashboard/api/state', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const now = Date.now();
    const isFirst = state.data === null;
    const prevSignature = state.providerSignature;
    const newRecent = [];
    if (!isFirst && state.recentRequestIds) {
      for (const request of data.requests?.recent || []) {
        if (!state.recentRequestIds.has(request.id)) newRecent.push(request);
      }
    }

    state.data = data;
    state.now = now;
    state.recentRequestIds = new Set((data.requests?.recent || []).map((request) => request.id));
    state.providerSignature = (data.providers || []).map((provider) => provider.id).join('|');

    computeVisibleSessions();
    updateMetrics();
    updateWarnings();
    updateEmptyState();
    if (isFirst || prevSignature !== state.providerSignature) updateLegend();

    graph.syncLayout();
    if (isFirst) {
      graph.fit(false);
    } else {
      for (const request of newRecent) graph.triggerRequest(request);
    }

    panel.render();
    setConnection(true);
    updateClock();
  } catch {
    setConnection(false);
    if (!state.data) {
      dom.graphEmpty.classList.remove('is-hidden');
      dom.emptyTitle.textContent = 'Нет связи с Rerouter';
      dom.emptyText.textContent = 'Проверь, что сервер запущен на 127.0.0.1:8787. Повторяем попытку…';
    }
  } finally {
    state.polling = false;
  }
}

/* ---------- UI events ---------- */

function syncWindowButtons() {
  for (const button of dom.windowButtons) {
    button.classList.toggle('is-active', Number(button.dataset.minutes) === state.windowMinutes);
  }
}

function handleControl(action, button) {
  if (action === 'zoom-in') {
    graph.zoomBy(1.25);
  } else if (action === 'zoom-out') {
    graph.zoomBy(0.8);
  } else if (action === 'fit') {
    graph.fit(true);
  } else if (action === 'relayout') {
    graph.relayout();
  } else if (action === 'pause') {
    state.paused = !state.paused;
    graph.setPaused(state.paused);
    button.classList.toggle('is-paused', state.paused);
    button.title = state.paused ? 'Продолжить анимацию' : 'Пауза анимации';
    button.setAttribute('aria-pressed', String(state.paused));
  }
}

function bindUi() {
  for (const button of dom.windowButtons) {
    button.addEventListener('click', () => {
      const minutes = Number(button.dataset.minutes);
      if (!minutes || minutes === state.windowMinutes) return;
      state.windowMinutes = minutes;
      syncWindowButtons();
      computeVisibleSessions();
      updateMetrics();
      graph.syncLayout();
      graph.fit(true);
      panel.render();
    });
  }

  dom.searchInput.addEventListener('input', () => {
    state.search = dom.searchInput.value;
    graph.refreshSearch();
  });
  dom.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      dom.searchInput.value = '';
      state.search = '';
      graph.refreshSearch();
      dom.searchInput.blur();
    }
  });

  document.querySelectorAll('.graph-controls [data-action]').forEach((button) => {
    button.addEventListener('click', () => handleControl(button.dataset.action, button));
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !event.target.matches?.('input')) {
      clearSelection();
    }
  });
}

function init() {
  initMetrics();
  bindUi();
  syncWindowButtons();
  graph.init();
  panel.render();
  updateClock();
  poll();
  setInterval(poll, POLL_MS);
  setInterval(updateClock, 1000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll();
  });
}

init();
