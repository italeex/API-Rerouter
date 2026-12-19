import {
  el,
  providerColor,
  poolKeyColor,
  providerLetter,
  shortModel,
  formatInt,
  formatTokens,
  formatDuration,
  timeAgo,
  formatDateTime,
  requestStatusInfo,
  keyStatusInfo,
  keyKindClass,
  providerTypeInfo,
  sessionStateInfo,
} from './util.js';

const RECENT_LIMIT = 40;
const SESSION_REQUEST_LIMIT = 12;

export function createPanel({ container, state, onSelectSession, onSelectProvider, onBack }) {
  const seenRequests = new Set();
  let firstRender = true;
  let lastSelectionKey = null;

  const data = () => state.data;
  const pool = () => state.data?.proxy?.pool || { keys: [] };
  const rerouterId = () => state.data?.rerouterProviderId || 'tokenrouter-pool';

  function sectionLabel(title, count = null) {
    return el(
      'div',
      { class: 'section-label' },
      title,
      count === null ? null : el('span', { class: 'count' }, String(count)),
    );
  }

  function statBox(label, value, note = null, small = false) {
    return el(
      'div',
      { class: 'stat-box' },
      el('div', { class: 'stat-label', title: label }, label),
      el('div', { class: `stat-value${small ? ' is-small' : ''}` }, value),
      note ? el('div', { class: 'stat-note', title: note }, note) : null,
    );
  }

  function keyStat(label, value) {
    return el(
      'div',
      { class: 'key-stat' },
      el('div', { class: 'key-stat-value' }, value),
      el('div', { class: 'key-stat-label' }, label),
    );
  }

  function infoRow(label, value, mono = false, muted = false) {
    const isNode = value instanceof Node;
    const valueNode = el(
      'span',
      {
        class: `info-value${mono ? ' mono' : ''}${muted ? ' is-muted' : ''}`,
        title: isNode ? null : String(value ?? ''),
      },
      value,
    );
    return el(
      'div',
      { class: 'info-row' },
      el('span', { class: 'info-label' }, label),
      valueNode,
    );
  }

  function linkButton(text, handler) {
    return el(
      'button',
      { type: 'button', class: 'link-button', onClick: handler },
      text,
    );
  }

  function feedEmptyLine(text) {
    return el('div', { class: 'feed-empty-line' }, text);
  }

  function requestCard(request, isActive) {
    const keys = pool().keys || [];
    const keyColor = request.keyId ? poolKeyColor(request.keyId, keys) : '#64748b';
    const title = request.sessionTitle ||
      (request.sessionId ? `Сессия ${request.sessionId.slice(0, 12)}…` : 'Запрос вне OpenCode');
    const model = request.model || request.sessionModel || '';
    const isNew = !firstRender && !seenRequests.has(request.id);
    const classes = [
      'request-card',
      isActive ? 'is-active' : (request.outcome ? `outcome-${request.outcome}` : 'outcome-active'),
      isActive ? `phase-${request.phase || 'queued'}` : '',
      isNew ? 'is-new' : '',
      request.sessionId ? 'is-clickable' : '',
    ].filter(Boolean).join(' ');

    const meta = [];
    if (request.sessionIsSubagent) {
      meta.push(el(
        'span',
        {
          class: 'req-subagent',
          title: request.parentSessionId ? `Субагент · родитель ${request.parentSessionId}` : 'Субагент',
        },
        'субагент',
      ));
    }
    if (request.keyId) {
      meta.push(el('span', { class: 'req-key', style: { '--key-color': keyColor } }, request.keyId));
    }
    if (Number(request.attempts) > 1) {
      meta.push(el('span', null, `попыток: ${request.attempts}`));
    }
    const usage = request.usage;
    if (usage && usage.completionTokens > 0) {
      const details = [];
      if (usage.promptTokens) details.push(`вход ${formatInt(usage.promptTokens)}`);
      if (usage.reasoningTokens) details.push(`reasoning ${formatInt(usage.reasoningTokens)}`);
      if (usage.cachedTokens) details.push(`кэш ${formatInt(usage.cachedTokens)}`);
      if (request.ttftMs != null) details.push(`TTFT ${formatDuration(request.ttftMs)}`);
      if (request.generationMs != null) details.push(`генерация ${formatDuration(request.generationMs)}`);
      meta.push(el(
        'span',
        { class: 'req-tokens', title: details.join(' · ') },
        `${formatTokens(usage.completionTokens)} ток.`,
      ));
    }
    if (typeof request.tps === 'number') {
      const tpsTitle = typeof request.streamTps === 'number'
        ? `Полный ответ: ${request.tps.toFixed(1)} t/s · поток: ${request.streamTps.toFixed(1)} t/s`
        : 'Скорость генерации: выходные токены / время генерации';
      meta.push(el(
        'span',
        { class: 'req-tps', title: tpsTitle },
        `${request.tps.toFixed(1)} t/s`,
      ));
    }
    if (isActive) {
      const now = state.now || Date.now();
      const elapsed = Math.max(0, now - request.startedAt);
      const phaseLabel = request.phase === 'queued'
        ? 'очередь'
        : request.phase === 'streaming'
          ? (request.stream ? 'SSE-поток' : 'ответ')
          : 'ожидание';
      meta.push(el('span', null, `${phaseLabel} · ${formatDuration(elapsed)}`));
      meta.push(el('span', null, timeAgo(request.startedAt, now)));
    } else {
      if (request.durationMs != null) {
        meta.push(el('span', null, formatDuration(request.durationMs)));
      }
      meta.push(el('span', null, timeAgo(request.endedAt || request.startedAt, state.now)));
    }

    const handler = request.sessionId && onSelectSession
      ? () => onSelectSession(request.sessionId)
      : null;

    return el(
      'div',
      {
        class: classes,
        role: handler ? 'button' : null,
        tabindex: handler ? '0' : null,
        title: `${title}${request.id ? ` · ${request.id}` : ''}`,
        onClick: handler || null,
        onKeyDown: handler
          ? (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              handler();
            }
          }
          : null,
      },
      el('span', { class: 'req-dot' }),
      el(
        'div',
        { class: 'req-body' },
        el(
          'div',
          { class: 'req-title-row' },
          el('span', { class: 'req-title' }, title),
          model ? el('span', { class: 'req-model' }, shortModel(model)) : null,
        ),
        el('div', { class: 'req-meta' }, meta),
      ),
      el('span', { class: 'req-status' }, requestStatusInfo(request, isActive)),
    );
  }

  function renderPoolStrip() {
    const keys = pool().keys || [];
    if (!keys.length) return null;
    const tpsByKey = new Map((data()?.tps?.keys || []).map((entry) => [entry.id, entry]));
    return el(
      'div',
      { class: 'pool-strip' },
      keys.map((key) => {
        const status = keyStatusInfo(key);
        const color = poolKeyColor(key.id, keys);
        const keyTps = tpsByKey.get(key.id);
        const stateText = keyTps && keyTps.tps > 0
          ? `${status.label} · ${keyTps.tps.toFixed(1)} t/s`
          : status.label;
        return el(
          'button',
          {
            type: 'button',
            class: 'pool-chip',
            style: { '--key-color': color },
            title: status.detail || key.id,
            onClick: () => onSelectProvider?.(rerouterId()),
          },
          el('span', { class: 'pool-chip-dot' }),
          el(
            'span',
            { class: 'pool-chip-copy' },
            el('span', { class: 'pool-chip-name' }, key.id),
            el('span', { class: 'pool-chip-state' }, stateText),
          ),
        );
      }),
    );
  }

  function panelHead({ eyebrow, title, sub, badge = true }) {
    return el(
      'div',
      { class: 'panel-head' },
      el(
        'div',
        null,
        el('div', { class: 'panel-eyebrow' }, el('span', { class: 'dot' }), eyebrow),
        el('h1', { class: 'panel-title' }, title),
        sub ? el('div', { class: 'panel-sub' }, sub) : null,
      ),
      badge
        ? el('div', { class: 'panel-head-side' }, el('span', { class: 'live-badge' }, 'LIVE'))
        : null,
    );
  }

  function keyCard(key, allKeys, keyTps = null) {
    const status = keyStatusInfo(key);
    const color = poolKeyColor(key.id, allKeys);
    const classes = `key-card ${keyKindClass(status.kind)}`;
    const ttftText = keyTps && keyTps.ttftP50Ms != null
      ? `${formatDuration(keyTps.ttftP50Ms)} / ${formatDuration(keyTps.ttftP95Ms)}`
      : '—';
    return el(
      'div',
      { class: classes, style: { '--key-color': color } },
      el(
        'div',
        { class: 'key-head' },
        el('span', { class: 'key-dot' }),
        el('span', { class: 'key-name' }, key.id),
        el('span', { class: 'key-state' }, status.label),
      ),
      el(
        'div',
        { class: 'key-stats' },
        keyStat('запросов', formatInt(key.attempts)),
        keyStat('успешно', formatInt(key.successes)),
        keyStat('429', formatInt(key.rateLimits)),
        keyStat('в полёте', formatInt(key.inFlight)),
        keyStat('t/s за 60 с', keyTps ? keyTps.tps.toFixed(1) : '—'),
        keyStat('стрим t/s', keyTps && keyTps.streamTps != null ? keyTps.streamTps.toFixed(1) : '—'),
        keyStat('TTFT p50 / p95', ttftText),
      ),
      el(
        'div',
        { class: 'key-meta' },
        [
          status.detail,
          keyTps && keyTps.requests > 0
            ? `${formatInt(keyTps.tokens)} вых. ток. за 60 с`
            : null,
          key.ewmaLatencyMs != null ? `средняя задержка ${formatDuration(key.ewmaLatencyMs)}` : null,
          key.ewmaTtftMs != null ? `TTFT EWMA ${formatDuration(key.ewmaTtftMs)}` : null,
        ].filter(Boolean).join(' · '),
      ),
    );
  }

  function miniSession(session, color = null) {
    const sessionColor = color || providerColor(session.providerId);
    const isLiveBusy = Boolean(session.busy || session.activeRequestCount > 0);
    const dotColor = isLiveBusy ? sessionColor : '#64748b';
    const metaParts = [shortModel(session.modelId)];
    if (session.agent) metaParts.push(session.agent);
    if (session.isSubagent) metaParts.push('субагент');
    const tokenTotal = session.tokens?.total || 0;
    if (tokenTotal > 0) metaParts.push(`${formatTokens(tokenTotal)} ток.`);
    return el(
      'button',
      {
        type: 'button',
        class: 'mini-session',
        title: session.title || session.id,
        onClick: () => onSelectSession?.(session.id),
      },
      el('span', {
        class: `mini-session-dot${isLiveBusy ? ' is-busy' : ''}`,
        style: { '--session-color': dotColor },
      }),
      el(
        'span',
        { class: 'mini-session-copy' },
        el('span', { class: 'mini-session-title' }, session.title || session.id),
        el('span', { class: 'mini-session-meta' }, metaParts.join(' · ')),
      ),
      el('span', { class: 'mini-session-ago' }, timeAgo(session.updatedAt, state.now)),
    );
  }

  function renderFeed() {
    const out = [];
    out.push(panelHead({
      eyebrow: 'LIVE FEED',
      title: 'Поток запросов',
      sub: 'Rerouter · активные и последние запросы',
    }));

    const dataObj = data();
    if (!dataObj) {
      out.push(el(
        'div',
        { class: 'empty-feed' },
        el('div', { class: 'empty-feed-icon' }, '◌'),
        el('div', { class: 'empty-feed-title' }, 'Подключаемся к Rerouter'),
        el('div', { class: 'empty-feed-text' }, 'Первое обновление придёт через мгновение.'),
      ));
      return out;
    }

    const poolStrip = renderPoolStrip();
    if (poolStrip) out.push(poolStrip);

    const active = dataObj.requests?.active || [];
    const recent = dataObj.requests?.recent || [];

    if (!active.length && !recent.length) {
      out.push(el(
        'div',
        { class: 'empty-feed' },
        el('div', { class: 'empty-feed-icon' }, '⚡'),
        el('div', { class: 'empty-feed-title' }, 'Запросов пока нет'),
        el(
          'div',
          { class: 'empty-feed-text' },
          'Запусти сессию через провайдера tokenrouter-pool (Rerouter) — здесь появится живой поток запросов с привязкой к сессии и ключу.',
        ),
      ));
      return out;
    }

    if (active.length) {
      out.push(sectionLabel('Сейчас в работе', active.length));
      out.push(el('div', { class: 'request-list' }, active.map((request) => requestCard(request, true))));
    } else {
      out.push(feedEmptyLine('Сейчас активных запросов нет — Rerouter ждёт новые.'));
    }

    out.push(sectionLabel('Последние запросы', recent.length));
    if (recent.length) {
      out.push(el(
        'div',
        { class: 'request-list' },
        recent.slice(0, RECENT_LIMIT).map((request) => requestCard(request, false)),
      ));
    } else {
      out.push(feedEmptyLine('Завершённых запросов пока нет.'));
    }
    return out;
  }

  function renderProvider(provider) {
    const dataObj = data();
    const color = providerColor(provider.id);
    const type = providerTypeInfo(provider);
    const out = [];

    out.push(el('button', { type: 'button', class: 'back-button', onClick: () => onBack?.() }, '← К потоку'));

    const badges = [el('span', { class: `badge ${type.className}` }, type.label)];
    if (provider.isDefaultProvider) {
      badges.push(el('span', { class: 'badge no-dot badge-recent' }, 'по умолчанию'));
    }
    if (provider.activeRequests > 0) {
      badges.push(el('span', { class: 'badge badge-busy' }, `сейчас запросов: ${provider.activeRequests}`));
    }

    out.push(el(
      'div',
      { class: 'entity-hero' },
      el('div', { class: 'entity-icon', style: { '--entity-color': color } }, providerLetter(provider.name || provider.id)),
      el(
        'div',
        { class: 'entity-copy' },
        el('h2', { class: 'entity-name' }, provider.name || provider.id),
        el('div', { class: 'entity-id' }, provider.id),
        el('div', { class: 'badge-row' }, badges),
      ),
    ));

    const modelCount = provider.modelCount || provider.observedModelCount || 0;
    out.push(el(
      'div',
      { class: 'stat-grid' },
      statBox('АКТИВНЫЕ СЕССИИ', formatInt(provider.liveSessionCount || 0), `${formatInt(provider.sessionCount || 0)} всего в базе`),
      statBox('В РАБОТЕ', formatInt(provider.busySessions || 0), `${formatInt(provider.activeRequests || 0)} активных запросов`),
      statBox('МОДЕЛИ', formatInt(modelCount), provider.observedModelCount ? `наблюдается: ${provider.observedModelCount}` : 'в конфиге'),
      statBox(
        'ТОКЕНЫ ЗА ВСЁ ВРЕМЯ',
        formatTokens(provider.tokens?.total || 0),
        `${formatTokens(provider.tokens?.input || 0)} вход · ${formatTokens(provider.tokens?.output || 0)} выход`,
      ),
    ));

    const infoRows = [
      infoRow('Адрес API', provider.baseURL || '—', true, !provider.baseURL),
      infoRow('Хост', provider.host || '—', true, !provider.host),
      infoRow('В конфиге OpenCode', provider.isConfigured ? 'да' : 'найден по сессиям'),
      infoRow(
        'Последняя активность',
        provider.latestActivityAt
          ? `${timeAgo(provider.latestActivityAt, state.now)} · ${formatDateTime(provider.latestActivityAt)}`
          : '—',
        false,
        !provider.latestActivityAt,
      ),
    ];
    if (provider.isDefaultProvider && dataObj.defaultModel) {
      infoRows.push(infoRow('Модель по умолчанию', dataObj.defaultModel, true));
    }
    out.push(el('div', { class: 'detail-section' }, el('div', { class: 'info-list' }, infoRows)));

    const isRerouter = provider.type === 'rerouter' || provider.id === rerouterId();
    if (isRerouter) {
      const stats = dataObj.proxy?.stats || {};
      const tps = dataObj.tps || {};
      const ttft = tps.ttft || dataObj.ttft || {};
      const history = dataObj.history || null;
      const avgTps = typeof tps.avg === 'number' ? tps.avg : null;
      const aggregateTps = typeof tps.aggregate === 'number' ? tps.aggregate : null;
      const streamAvg = typeof tps.streamAvg === 'number' ? tps.streamAvg : null;
      const concurrency = typeof tps.concurrency === 'number' ? tps.concurrency : null;
      const keys = dataObj.proxy?.pool?.keys || [];
      const activeKeys = tps.activeKeys || 0;
      const tpsByKey = new Map((tps.keys || []).map((entry) => [entry.id, entry]));
      out.push(sectionLabel('Сводка Rerouter'));
      out.push(el(
        'div',
        { class: 'stat-grid' },
        statBox('ЗАПРОСОВ', formatInt(stats.requests || 0), `за ${formatDuration(stats.uptimeMs || 0)}`),
        statBox('ЗАВЕРШЕНО', formatInt(stats.completed || 0), `ошибок: ${formatInt(stats.failed || 0)}`),
        statBox(
          'ПОВТОРЫ / HEDGE',
          `${formatInt(stats.retries || 0)} / ${formatInt(stats.hedgedAttempts || 0)}`,
          `hedge wins: ${formatInt(stats.hedgeWins || 0)} · loses: ${formatInt(stats.hedgeLosses || 0)} · подавлено: ${formatInt(stats.hedgeSuppressed || 0)}`,
        ),
        statBox('ОЧЕРЕДЬ', formatInt(stats.queueWaits || 0), `отменено: ${formatInt(stats.aborted || 0)}`),
        statBox(
          'СУММАРНЫЙ TPS',
          aggregateTps != null ? `${aggregateTps.toFixed(1)} t/s` : '—',
          aggregateTps != null
            ? `поток ${avgTps != null ? avgTps.toFixed(1) : '—'} t/s · стрим ${streamAvg != null ? streamAvg.toFixed(1) : '—'} t/s · ×${concurrency != null ? concurrency.toFixed(1) : '—'} · ключей ${activeKeys}/${keys.length}`
            : 'ждём usage от модели',
        ),
        statBox(
          'TTFT p50 / p95',
          ttft.p50Ms != null ? `${formatDuration(ttft.p50Ms)} / ${formatDuration(ttft.p95Ms)}` : '—',
          `${formatInt(ttft.count || 0)} замеров за 60 с`,
        ),
        statBox(
          'ТОКЕНЫ',
          formatTokens(stats.tokens?.total || 0),
          `вход ${formatTokens(stats.tokens?.prompt || 0)} · выход ${formatTokens(stats.tokens?.completion || 0)}`,
        ),
        statBox(
          'HEDGE БЮДЖЕТ',
          `${formatInt(stats.hedgeBudget?.active || 0)} / ${formatInt(stats.hedgeBudget?.maxConcurrentHedges || 0)}`,
          `за минуту ${formatInt(stats.hedgeBudget?.launchesLastMinute || 0)} / ${formatInt(stats.hedgeBudget?.maxHedgesPerMinute || 0)} · подавлено concurrently ${formatInt(stats.hedgeSuppressedConcurrent || 0)}, rate ${formatInt(stats.hedgeSuppressedRate || 0)}`,
        ),
      ));

      const historySection = history ? [
        sectionLabel('История за 24 ч', formatInt(history.requests?.total || 0)),
        el(
          'div',
          { class: 'stat-grid' },
          statBox(
            'УСПЕШНО',
            history.requests?.successRate != null ? `${history.requests.successRate.toFixed(1)}%` : '—',
            `${formatInt(history.requests?.completed || 0)} ок · ${formatInt(history.requests?.failed || 0)} ош. · ${formatInt(history.requests?.aborted || 0)} отменено`,
          ),
          statBox(
            'ПОПЫТКИ / HEDGE',
            `${formatInt(history.attempts?.total || 0)} / ${formatInt(history.hedges?.launches || 0)}`,
            `wins ${formatInt(history.hedges?.wins || 0)} · rate ${history.hedges?.winRate != null ? `${history.hedges.winRate.toFixed(1)}%` : '—'} · подавлено conc ${formatInt(history.hedges?.suppressedConcurrent || 0)}, rate ${formatInt(history.hedges?.suppressedRate || 0)}`,
          ),
          statBox(
            'TTFT p50 / p95',
            history.ttft?.p50Ms != null ? `${formatDuration(history.ttft.p50Ms)} / ${formatDuration(history.ttft.p95Ms)}` : '—',
            `${formatInt(history.ttft?.count || 0)} замеров · avg ${history.ttft?.avgMs != null ? formatDuration(history.ttft.avgMs) : '—'}`,
          ),
          statBox(
            'СКОРОСТЬ',
            history.tps?.streamAvg != null ? `${history.tps.streamAvg.toFixed(1)} t/s` : '—',
            `полный ответ ${history.tps?.avg != null ? `${history.tps.avg.toFixed(1)} t/s` : '—'} · токенов ${formatTokens(history.tps?.completionTokens || 0)}`,
          ),
        ),
        el(
          'div',
          { class: 'note-box' },
          `Ошибки: ${history.failures?.total ? Object.entries(history.failures.byKind || {}).map(([kind, count]) => `${kind}: ${count}`).join(', ') : 'нет'} · Retry kinds: ${Object.keys(history.retries?.byKind || {}).length ? Object.entries(history.retries.byKind).map(([kind, count]) => `${kind}: ${count}`).join(', ') : 'нет'}`,
        ),
      ] : [];
      if (historySection.length) out.push(...historySection);

      out.push(sectionLabel('Ключи пула', keys.length));
      if (keys.length) {
        out.push(el('div', { class: 'key-list' }, keys.map((key) => keyCard(key, keys, tpsByKey.get(key.id) || null))));
      } else {
        out.push(feedEmptyLine('В пуле нет ключей.'));
      }

      const active = dataObj.requests?.active || [];
      const recent = dataObj.requests?.recent || [];
      const combined = [
        ...active.map((request) => ({ request, active: true })),
        ...recent.map((request) => ({ request, active: false })),
      ].slice(0, 8);
      out.push(sectionLabel('Запросы через Rerouter', active.length + recent.length));
      if (combined.length) {
        out.push(el(
          'div',
          { class: 'request-list' },
          combined.map(({ request, active: isActive }) => requestCard(request, isActive)),
        ));
      } else {
        out.push(el(
          'div',
          { class: 'note-box' },
          'Запросов через Rerouter пока не было. Как только OpenCode отправит запрос через tokenrouter-pool, он появится здесь с привязкой к сессии и ключу.',
        ));
      }
    } else {
      out.push(el(
        'div',
        { class: 'note-box' },
        'Запросы к этому провайдеру идут напрямую из OpenCode — Rerouter видит только сессии и активность из базы OpenCode.',
      ));
    }

    const sessions = (state.visibleSessions || []).filter((session) => session.providerId === provider.id);
    out.push(sectionLabel('Сессии провайдера', sessions.length));
    if (sessions.length) {
      out.push(el(
        'div',
        { class: 'mini-session-list' },
        sessions.slice(0, 60).map((session) => miniSession(session, color)),
      ));
    } else {
      out.push(feedEmptyLine('Прямо сейчас активных сессий этого провайдера нет.'));
    }

    return out;
  }

  function renderSession(session) {
    const dataObj = data();
    const provider = (dataObj.providers || []).find((item) => item.id === session.providerId) || null;
    const color = providerColor(session.providerId);
    const out = [];

    out.push(el('button', { type: 'button', class: 'back-button', onClick: () => onBack?.() }, '← К потоку'));

    const stateInfo = sessionStateInfo(session);
    const badges = [
      el('span', { class: `badge ${stateInfo.className}` }, stateInfo.label),
      session.isSubagent ? el('span', { class: 'badge badge-sub no-dot' }, 'субагент') : null,
      session.agent ? el('span', { class: 'badge no-dot' }, session.agent) : null,
      session.activeRequestCount > 0
        ? el('span', { class: 'badge badge-busy' }, `запросов: ${session.activeRequestCount}`)
        : null,
    ].filter(Boolean);

    out.push(el(
      'div',
      { class: 'entity-hero' },
      el(
        'div',
        { class: 'entity-icon is-session', style: { '--entity-color': color } },
        providerLetter(session.providerName || session.providerId),
      ),
      el(
        'div',
        { class: 'entity-copy' },
        el('h2', { class: 'entity-name' }, session.title || session.id),
        el('div', { class: 'entity-id' }, session.id),
        el('div', { class: 'badge-row' }, badges),
      ),
    ));

    out.push(el(
      'div',
      { class: 'stat-grid' },
      statBox('ТОКЕНЫ', formatTokens(session.tokens?.total || 0), `кэш: ${formatTokens(session.tokens?.cacheRead || 0)}`),
      statBox('ВХОД', formatTokens(session.tokens?.input || 0), 'prompt tokens'),
      statBox('ВЫХОД', formatTokens(session.tokens?.output || 0), `reasoning: ${formatTokens(session.tokens?.reasoning || 0)}`),
      statBox('ОБНОВЛЕНА', timeAgo(session.updatedAt, state.now), formatDateTime(session.updatedAt), true),
    ));

    const parent = session.parentId
      ? (dataObj.sessions || []).find((item) => item.id === session.parentId)
      : null;
    const providerValue = provider
      ? linkButton(provider.name || provider.id, () => onSelectProvider?.(provider.id))
      : (session.providerName || session.providerId);
    const parentValue = session.parentId
      ? (parent
        ? linkButton(parent.title || parent.id, () => onSelectSession?.(parent.id))
        : el('span', { class: 'mono' }, session.parentId))
      : '—';

    out.push(el(
      'div',
      { class: 'detail-section' },
      el(
        'div',
        { class: 'info-list' },
        infoRow('Провайдер', providerValue),
        infoRow('Модель', session.modelId || '—', true, !session.modelId),
        infoRow('Вариант', session.variant || '—', false, !session.variant),
        infoRow('Агент', session.agent || '—', false, !session.agent),
        infoRow('Папка', session.directory || '—', true, !session.directory),
        infoRow('Проект', session.projectName || '—', false, !session.projectName),
        infoRow('Родитель', parentValue, !session.parentId, !session.parentId),
        infoRow('Создана', formatDateTime(session.createdAt), false, !session.createdAt),
        infoRow(
          'Обновлена',
          `${formatDateTime(session.updatedAt)} · ${timeAgo(session.updatedAt, state.now)}`,
          false,
          !session.updatedAt,
        ),
      ),
    ));

    const subagents = (dataObj.sessions || [])
      .filter((item) => item.parentId === session.id)
      .sort((a, b) => (Number(b.live) - Number(a.live)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
    if (subagents.length) {
      out.push(sectionLabel('Субагенты', subagents.length));
      out.push(el(
        'div',
        { class: 'mini-session-list' },
        subagents.slice(0, 12).map((item) => miniSession(item, providerColor(item.providerId))),
      ));
    }

    const isRerouter = provider?.type === 'rerouter' || session.providerId === rerouterId();
    const active = (dataObj.requests?.active || []).filter((request) => request.sessionId === session.id);
    const recent = (dataObj.requests?.recent || []).filter((request) => request.sessionId === session.id);

    if (isRerouter) {
      out.push(sectionLabel('Запросы сессии', active.length + recent.length));
      if (active.length || recent.length) {
        out.push(el(
          'div',
          { class: 'request-list' },
          [
            ...active.map((request) => requestCard(request, true)),
            ...recent.slice(0, SESSION_REQUEST_LIMIT).map((request) => requestCard(request, false)),
          ],
        ));
      } else {
        out.push(el('div', { class: 'note-box' }, 'В текущем буфере Rerouter нет запросов этой сессии. Новые запросы появятся здесь автоматически.'));
      }
    } else {
      out.push(el(
        'div',
        { class: 'note-box is-amber' },
        'Эта сессия подключена к провайдеру напрямую, не через Rerouter. Детали её запросов недоступны — видны только метаданные из OpenCode.',
      ));
    }

    return out;
  }

  function renderMissing(message) {
    return [
      el('button', { type: 'button', class: 'back-button', onClick: () => onBack?.() }, '← К потоку'),
      el('div', { class: 'note-box is-amber' }, message),
    ];
  }

  function render() {
    const prevScroll = container.scrollTop;
    const selectionKey = state.selected ? `${state.selected.type}:${state.selected.id}` : 'feed';
    const selectionChanged = selectionKey !== lastSelectionKey;
    const dataObj = data();

    let children;
    if (!dataObj) {
      children = renderFeed();
    } else if (state.selected?.type === 'provider') {
      const provider = (dataObj.providers || []).find((item) => item.id === state.selected.id);
      children = provider ? renderProvider(provider) : renderMissing('Провайдер не найден в текущем снимке.');
    } else if (state.selected?.type === 'session') {
      const session = (dataObj.sessions || []).find((item) => item.id === state.selected.id);
      children = session ? renderSession(session) : renderMissing('Сессия не найдена в текущем снимке.');
    } else {
      children = renderFeed();
    }

    container.replaceChildren(...children);
    container.scrollTop = selectionChanged ? 0 : prevScroll;
    lastSelectionKey = selectionKey;

    if (dataObj) {
      const all = [
        ...(dataObj.requests?.active || []),
        ...(dataObj.requests?.recent || []),
      ];
      for (const request of all) seenRequests.add(request.id);
      if (seenRequests.size > 600) {
        const current = new Set(all.map((request) => request.id));
        seenRequests.clear();
        for (const id of current) seenRequests.add(id);
      }
    }
    firstRender = false;
  }

  return { render };
}
