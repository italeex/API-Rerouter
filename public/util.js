export const WINDOW_LABELS = {
  5: '5 мин',
  30: '30 мин',
  120: '2 ч',
  1440: '24 ч',
};

export const KNOWN_PROVIDER_COLORS = {
  'tokenrouter-pool': '#38bdf8',
  rerouter: '#38bdf8',
  tokenrouter: '#a78bfa',
  opencode: '#34d399',
  'opencode-go': '#fbbf24',
  anthropic: '#fb923c',
  openai: '#2dd4bf',
  openrouter: '#c084fc',
  google: '#60a5fa',
  deepseek: '#818cf8',
  ollama: '#cbd5e1',
};

export const PROVIDER_PALETTE = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#f472b6',
  '#22d3ee', '#818cf8', '#4ade80', '#fb923c', '#c084fc', '#2dd4bf',
];

export const KEY_PALETTE = [
  '#38bdf8', '#f472b6', '#fbbf24', '#34d399', '#a78bfa', '#fb923c', '#22d3ee', '#fb7185',
];

export const METRIC_ICONS = {
  sessions: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="7" r="3.1" stroke="currentColor" stroke-width="1.7"/><circle cx="5.5" cy="17.5" r="2.5" stroke="currentColor" stroke-width="1.7"/><circle cx="18.5" cy="17.5" r="2.5" stroke="currentColor" stroke-width="1.7"/><path d="M10.3 9.7 7 15.1M13.7 9.7 17 15.1M8 17.5h8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" opacity=".7"/></svg>',
  providers: '<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="4" width="7.2" height="7.2" rx="2.1" stroke="currentColor" stroke-width="1.7"/><rect x="13.3" y="12.8" width="7.2" height="7.2" rx="2.1" stroke="currentColor" stroke-width="1.7"/><path d="M10.7 7.6h3.8a2 2 0 0 1 2 2v3.2M7.1 11.2v3.6a2 2 0 0 0 2 2h4.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" opacity=".75"/></svg>',
  requests: '<svg viewBox="0 0 24 24" fill="none"><path d="M13.2 3.2 5.7 13h5.1l-.9 7.8L18.3 10h-5.4l.3-6.8Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>',
  active: '<svg viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="2.4" fill="currentColor"/><circle cx="12" cy="12" r="5.2" stroke="currentColor" stroke-width="1.5" opacity=".75"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.3" stroke-dasharray="3 3.5" opacity=".45"/></svg>',
  tokens: '<svg viewBox="0 0 24 24" fill="none"><ellipse cx="12" cy="6.4" rx="6.8" ry="3" stroke="currentColor" stroke-width="1.6"/><path d="M5.2 6.4v5.3c0 1.7 3 3 6.8 3s6.8-1.3 6.8-3V6.4M5.2 11.7V17c0 1.7 3 3 6.8 3s6.8-1.3 6.8-3v-5.3" stroke="currentColor" stroke-width="1.6"/></svg>',
  speed: '<svg viewBox="0 0 24 24" fill="none"><path d="M4.3 16.3a8.7 8.7 0 1 1 15.4 0" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><path d="m12 13.6 4.1-4.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="14.2" r="1.7" fill="currentColor"/></svg>',
};

export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key === 'style') {
        if (typeof value === 'string') node.setAttribute('style', value);
        else {
          for (const [prop, propValue] of Object.entries(value)) {
            if (prop.startsWith('--')) node.style.setProperty(prop, propValue);
            else node.style[prop] = propValue;
          }
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  const append = (child) => {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      for (const item of child) append(item);
      return;
    }
    if (child instanceof Node) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  };
  for (const child of children) append(child);
  return node;
}

export function hashString(value) {
  const text = String(value ?? '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function seededPair(value) {
  const hash = hashString(value);
  return [
    (hash % 10007) / 10007,
    ((Math.floor(hash / 10007) % 10007) / 10007),
  ];
}

export function providerColor(id) {
  if (KNOWN_PROVIDER_COLORS[id]) return KNOWN_PROVIDER_COLORS[id];
  return PROVIDER_PALETTE[hashString(id || 'provider') % PROVIDER_PALETTE.length];
}

export function poolKeyColor(keyId, allKeys = []) {
  const index = allKeys.findIndex((key) => key.id === keyId);
  if (index >= 0) return KEY_PALETTE[index % KEY_PALETTE.length];
  return KEY_PALETTE[hashString(keyId || 'key') % KEY_PALETTE.length];
}

export function hexToRgba(hex, alpha = 1) {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex || ''));
  if (!match) return `rgba(125, 211, 252, ${alpha})`;
  const r = Number.parseInt(match[1], 16);
  const g = Number.parseInt(match[2], 16);
  const b = Number.parseInt(match[3], 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function providerLetter(name) {
  const text = String(name || '?').trim();
  return text ? text.charAt(0).toUpperCase() : '?';
}

export function truncateText(text, max = 80) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

export function formatInt(value) {
  const number = Number(value) || 0;
  return new Intl.NumberFormat('ru-RU').format(Math.round(number));
}

export function formatTokens(value) {
  const number = Number(value) || 0;
  if (number >= 1e9) return `${(number / 1e9).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} млрд`;
  if (number >= 1e6) return `${(number / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} млн`;
  if (number >= 1e3) return `${(number / 1e3).toLocaleString('ru-RU', { maximumFractionDigits: number >= 1e5 ? 0 : 1 })} тыс.`;
  return formatInt(number);
}

export function formatDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—';
  const value = Math.max(0, Number(ms));
  if (value < 1000) return `${Math.round(value)} мс`;
  if (value < 60_000) return `${(value / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} с`;
  const totalSeconds = Math.round(value / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} м ${String(seconds).padStart(2, '0')} с`;
}

export function timeAgo(timestamp, now = Date.now()) {
  if (!timestamp) return '—';
  const diff = Math.max(0, now - timestamp);
  if (diff < 5000) return 'только что';
  if (diff < 60_000) return `${Math.floor(diff / 1000)} с назад`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} мин назад`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} ч назад`;
  return `${Math.floor(diff / 86_400_000)} дн назад`;
}

export function formatClockTime(timestamp) {
  if (!timestamp) return '—';
  return new Date(timestamp).toLocaleTimeString('ru-RU', {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

export function formatDateTime(timestamp) {
  if (!timestamp) return '—';
  return new Date(timestamp).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function shortModel(model) {
  if (!model) return 'модель не указана';
  const parts = String(model).split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(model);
}

export function providerTypeInfo(provider) {
  if (provider?.type === 'rerouter') return { label: 'Локальный прокси', className: 'badge-local' };
  if (provider?.type === 'builtin') return { label: 'Встроенный', className: 'badge-builtin' };
  if (provider?.type === 'configured') return { label: 'Прямой провайдер', className: 'badge-configured' };
  return { label: 'Найден по сессиям', className: 'badge-configured' };
}

export function sessionStateInfo(session) {
  if (session?.busy) return { label: 'в работе', className: 'badge-busy' };
  if (session?.recent) return { label: 'недавно', className: 'badge-recent' };
  return { label: 'простаивает', className: 'badge-idle' };
}

export function keyStatusInfo(key) {
  if (key.enabled === false) {
    return { kind: 'disabled', label: 'выключен', detail: 'Ключ отключён в keys.json' };
  }
  if (key.quarantined) {
    return {
      kind: 'quarantined',
      label: 'карантин',
      detail: `${key.quarantineReason || 'ошибка авторизации'} · осталось ${formatDuration(key.quarantinedRemainingMs || 0)}`,
    };
  }
  if (Number(key.cooldownRemainingMs) > 0) {
    return {
      kind: 'cooling',
      label: `пауза ${Math.ceil(Number(key.cooldownRemainingMs) / 1000)} с`,
      detail: `Cooldown после 429 · осталось ${formatDuration(key.cooldownRemainingMs)}`,
    };
  }
  if (Number(key.inFlight) > 0) {
    return { kind: 'active', label: `в полёте ${key.inFlight}`, detail: 'Ключ сейчас обслуживает запросы' };
  }
  const last = key.lastUsedAt
    ? `Последний ответ: ${key.lastStatus ?? '—'} · ${key.lastLatencyMs != null ? formatDuration(key.lastLatencyMs) : '—'} · ${timeAgo(key.lastUsedAt)}`
    : 'Ещё не использовался';
  return { kind: 'idle', label: 'свободен', detail: last };
}

export function keyKindClass(kind) {
  if (kind === 'active') return 'is-active';
  if (kind === 'cooling') return 'is-cooling';
  if (kind === 'quarantined') return 'is-quarantined';
  if (kind === 'disabled') return 'is-disabled';
  return 'is-idle';
}

export function requestStatusInfo(request, isActive = false) {
  if (isActive) {
    if (request.phase === 'queued') return 'в очереди';
    if (request.phase === 'streaming') return request.stream ? 'SSE' : 'ответ';
    return 'ожидает';
  }
  if (request.outcome === 'completed') return request.status ? String(request.status) : 'OK';
  if (request.outcome === 'aborted') return 'отменён';
  return request.status ? String(request.status) : 'ошибка';
}

export function requestColor(request, isActive = false) {
  if (isActive) return request.phase === 'queued' ? '#fbbf24' : '#38bdf8';
  if (request.outcome === 'completed') return '#34d399';
  if (request.outcome === 'failed') return '#fb7185';
  return '#94a3b8';
}
