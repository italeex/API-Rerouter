import {
  el,
  hexToRgba,
  providerColor,
  poolKeyColor,
  providerLetter,
  truncateText,
  shortModel,
  formatTokens,
  timeAgo,
  hashString,
  seededPair,
  requestColor,
  providerTypeInfo,
  sessionStateInfo,
} from './util.js';

const TAU = Math.PI * 2;
const FONT_SANS = '"Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif';
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function createGraph({ state, canvas, shell, tooltip, onSelect, onClearSelection }) {
  const ctx = canvas.getContext('2d');
  let viewport = { width: 0, height: 0, dpr: 1 };
  const camera = { scale: 1, offsetX: 0, offsetY: 0 };
  let cameraTarget = null;
  let cameraTouched = false;
  const nodes = new Map();
  const edges = [];
  const primaryEdgeBySession = new Map();
  let simulationAlpha = 0;
  let hoveredNodeId = null;
  let paused = false;
  let initialized = false;
  let rafId = 0;
  let animationClock = 0;
  let lastFrameTs = 0;
  let packets = [];
  let ripples = [];
  const activeSpawnAt = new Map();
  let drag = null;

  function selectedNodeId() {
    if (!state.selected) return null;
    return `${state.selected.type === 'provider' ? 'p' : 's'}:${state.selected.id}`;
  }

  function toScreen(x, y) {
    return { x: x * camera.scale + camera.offsetX, y: y * camera.scale + camera.offsetY };
  }

  function toWorld(sx, sy) {
    return { x: (sx - camera.offsetX) / camera.scale, y: (sy - camera.offsetY) / camera.scale };
  }

  function nodeScreenRadius(node) {
    return Math.max(4.2, node.radius * clamp(camera.scale, 0.72, 1.45));
  }

  function computeAnchors(providers = []) {
    const anchors = new Map();
    const width = viewport.width || 1200;
    const height = viewport.height || 700;
    const cx = width / 2;
    const cy = height / 2 + 8;
    const count = providers.length;
    const radius = Math.min(width, height) * (count <= 2 ? 0.24 : 0.275);
    providers.forEach((provider, index) => {
      let x = cx;
      let y = cy;
      if (count === 2) {
        x = cx + (index === 0 ? -1 : 1) * radius;
      } else if (count > 2) {
        const angle = -Math.PI / 2 + index * (TAU / count);
        x = cx + Math.cos(angle) * radius;
        y = cy + Math.sin(angle) * radius;
      }
      anchors.set(`p:${provider.id}`, { x, y });
    });
    return anchors;
  }

  function matchesProvider(provider) {
    const query = state.search.trim().toLowerCase();
    if (!query) return false;
    return [provider.id, provider.name, provider.baseURL, provider.host]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(query));
  }

  function matchesSession(session) {
    const query = state.search.trim().toLowerCase();
    if (!query) return false;
    return [
      session.id, session.title, session.providerId, session.providerName,
      session.modelId, session.directory, session.agent, session.parentId,
    ].filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
  }

  function updateSearchFlags() {
    for (const node of nodes.values()) {
      if (!state.search.trim()) node.searchMatch = false;
      else node.searchMatch = node.kind === 'provider'
        ? matchesProvider(node.data || {})
        : matchesSession(node.data || {});
    }
  }

  function visibleProviders() {
    return (state.data?.providers || []).filter((provider) => provider.live);
  }

  function syncLayout() {
    if (!viewport.width) resizeCanvas();
    const providers = visibleProviders();
    const sessions = state.visibleSessions || [];
    const counts = new Map();
    for (const session of sessions) {
      const entry = counts.get(session.providerId) || { total: 0, busy: 0 };
      entry.total++;
      if (session.busy) entry.busy++;
      counts.set(session.providerId, entry);
    }

    const anchors = computeAnchors(providers);
    const validIds = new Set();
    const providerNodes = new Map();
    let changed = false;
    let anchorsChanged = false;
    const providerSignature = providers.map((p) => p.id).join('|');

    if (providerSignature !== lastProviderSignature) {
      lastProviderSignature = providerSignature;
      changed = true;
      anchorsChanged = true;
    }

    for (const provider of providers) {
      const id = `p:${provider.id}`;
      validIds.add(id);
      const count = counts.get(provider.id) || { total: 0, busy: 0 };
      const radius = 25 + Math.min(7, Math.sqrt(count.total) * 2.1);
      const anchor = anchors.get(id) || { x: viewport.width / 2, y: viewport.height / 2 };
      let node = nodes.get(id);
      if (!node) {
        node = {
          id,
          kind: 'provider',
          refId: provider.id,
          x: anchor.x,
          y: anchor.y,
          vx: 0,
          vy: 0,
          anchor: { ...anchor },
          fixed: false,
          radius,
          color: providerColor(provider.id),
        };
        nodes.set(id, node);
        changed = true;
      } else {
        const anchorMoved = !node.fixed && (node.anchor.x !== anchor.x || node.anchor.y !== anchor.y);
        if (!node.fixed) {
          node.anchor = { ...anchor };
          if (anchorMoved) anchorsChanged = true;
        }
        node.radius = radius;
        node.color = providerColor(provider.id);
      }
      node.data = provider;
      node.label = provider.name || provider.id;
      node.visibleSessionCount = count.total;
      node.visibleBusyCount = count.busy;
      providerNodes.set(provider.id, node);
    }

    for (const session of sessions) {
      const providerNode = providerNodes.get(session.providerId);
      if (!providerNode) continue;
      const id = `s:${session.id}`;
      validIds.add(id);
      const radius = session.isSubagent ? 5.8 : 8.8;
      let node = nodes.get(id);
      if (!node) {
        const [seedA, seedB] = seededPair(session.id);
        const angle = seedA * TAU;
        const distance = 28 + seedB * 70;
        node = {
          id,
          kind: 'session',
          refId: session.id,
          x: providerNode.x + Math.cos(angle) * distance,
          y: providerNode.y + Math.sin(angle) * distance,
          vx: 0,
          vy: 0,
          fixed: false,
          radius,
          color: providerColor(session.providerId),
        };
        nodes.set(id, node);
        changed = true;
      } else {
        node.radius = radius;
        node.color = providerColor(session.providerId);
      }
      node.data = session;
      node.label = session.title || session.id;
      node.providerId = session.providerId;
      node.providerNodeId = providerNode.id;
      node.isSubagent = Boolean(session.isSubagent);
      node.busy = Boolean(session.busy);
      node.activeRequestCount = Number(session.activeRequestCount) || 0;
    }

    for (const id of [...nodes.keys()]) {
      if (!validIds.has(id)) {
        nodes.delete(id);
        changed = true;
        if (hoveredNodeId === id) {
          hoveredNodeId = null;
          hideTooltip();
        }
      }
    }
    edges.length = 0;
    primaryEdgeBySession.clear();
    for (const session of sessions) {
      const sourceId = `s:${session.id}`;
      const targetId = `p:${session.providerId}`;
      if (!nodes.has(sourceId) || !nodes.has(targetId)) continue;
      const sign = hashString(`e:${session.id}`) % 2 === 0 ? 1 : -1;
      const magnitude = 0.07 + (hashString(`b:${session.id}`) % 6) * 0.014;
      const primary = {
        id: `e:${session.id}`,
        sessionId: session.id,
        sourceId,
        targetId,
        kind: session.isSubagent ? 'sub' : 'main',
        bend: sign * magnitude,
      };
      primaryEdgeBySession.set(session.id, primary);
      edges.push(primary);
      if (session.isSubagent && session.parentId && nodes.has(`s:${session.parentId}`)) {
        edges.push({
          id: `pe:${session.id}`,
          sessionId: session.id,
          sourceId,
          targetId: `s:${session.parentId}`,
          kind: 'parent',
          bend: 0,
        });
      }
    }

    updateSearchFlags();

    if (changed || anchorsChanged) {
      warmUp(changed ? 150 : 80);
      simulationAlpha = 0.22;
    }
    refreshTooltipContent();
    return { changed };
  }
  let lastProviderSignature = null;

  function forceAccumulator() {
    const list = [...nodes.values()];
    const forces = new Map();
    for (const node of list) forces.set(node.id, { x: 0, y: 0 });

    for (const node of list) {
      if (node.kind !== 'provider' || node.fixed) continue;
      const force = forces.get(node.id);
      force.x += (node.anchor.x - node.x) * 0.035;
      force.y += (node.anchor.y - node.y) * 0.035;
    }

    for (const edge of edges) {
      if (edge.kind === 'parent') continue;
      const a = nodes.get(edge.sourceId);
      const b = nodes.get(edge.targetId);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const distance = Math.hypot(dx, dy) || 0.001;
      const rest = a.isSubagent ? 86 : 108;
      const pull = (distance - rest) * 0.018;
      const forceA = forces.get(a.id);
      const forceB = forces.get(b.id);
      const fx = (dx / distance) * pull;
      const fy = (dy / distance) * pull;
      forceA.x += fx;
      forceA.y += fy;
      if (!b.fixed) {
        forceB.x -= fx * 0.55;
        forceB.y -= fy * 0.55;
      }
    }

    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist2 = dx * dx + dy * dy;
        if (dist2 < 1) {
          dx = 0.01;
          dy = 0.01;
          dist2 = 2;
        }
        const distance = Math.sqrt(dist2);
        let strength;
        if (a.kind === 'provider' && b.kind === 'provider') strength = 90_000;
        else if (a.kind === 'provider' || b.kind === 'provider') strength = 2600;
        else strength = a.providerId === b.providerId ? 5000 : 7200;
        const magnitude = Math.min(strength / dist2, 7);
        const ux = dx / distance;
        const uy = dy / distance;
        const forceA = forces.get(a.id);
        const forceB = forces.get(b.id);
        forceA.x -= ux * magnitude;
        forceA.y -= uy * magnitude;
        forceB.x += ux * magnitude;
        forceB.y += uy * magnitude;
      }
    }
    return { list, forces };
  }

  function physicsStep(damping) {
    const { list, forces } = forceAccumulator();
    for (const node of list) {
      if (node.fixed) {
        node.vx = 0;
        node.vy = 0;
        continue;
      }
      const force = forces.get(node.id);
      node.vx = (node.vx + force.x) * damping;
      node.vy = (node.vy + force.y) * damping;
      const speed = Math.hypot(node.vx, node.vy);
      if (speed > 20) {
        node.vx = (node.vx / speed) * 20;
        node.vy = (node.vy / speed) * 20;
      }
      node.x += node.vx;
      node.y += node.vy;
    }
  }

  function warmUp(iterations = 160) {
    for (let i = 0; i < iterations; i++) physicsStep(0.78);
    for (const node of nodes.values()) {
      node.vx = 0;
      node.vy = 0;
    }
  }

  function fitInternal(animate) {
    if (!nodes.size || viewport.width < 2 || viewport.height < 2) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes.values()) {
      const padX = node.kind === 'provider' ? node.radius + 58 : node.isSubagent ? node.radius + 28 : node.radius + 72;
      const padY = node.kind === 'provider' ? node.radius + 46 : node.radius + 32;
      minX = Math.min(minX, node.x - padX);
      minY = Math.min(minY, node.y - padY);
      maxX = Math.max(maxX, node.x + padX);
      maxY = Math.max(maxY, node.y + padY);
    }
    const boxW = Math.max(1, maxX - minX);
    const boxH = Math.max(1, maxY - minY);
    const padL = 34;
    const padR = 34;
    const padT = 84;
    const padB = 64;
    const availW = Math.max(60, viewport.width - padL - padR);
    const availH = Math.max(60, viewport.height - padT - padB);
    const scale = clamp(Math.min(availW / boxW, availH / boxH), 0.28, 1.35);
    const offsetX = padL + (availW - boxW * scale) / 2 - minX * scale;
    const offsetY = padT + (availH - boxH * scale) / 2 - minY * scale;
    if (animate) {
      cameraTarget = { scale, offsetX, offsetY };
    } else {
      camera.scale = scale;
      camera.offsetX = offsetX;
      camera.offsetY = offsetY;
      cameraTarget = null;
    }
  }

  function fit(animate = true) {
    cameraTouched = false;
    fitInternal(animate);
  }

  function relayout() {
    const providers = visibleProviders();
    const anchors = computeAnchors(providers);
    for (const node of nodes.values()) {
      node.fixed = false;
      node.vx = 0;
      node.vy = 0;
      if (node.kind === 'provider') {
        const anchor = anchors.get(node.id);
        if (anchor) {
          node.x = anchor.x;
          node.y = anchor.y;
          node.anchor = { ...anchor };
        }
      } else {
        const provider = nodes.get(node.providerNodeId);
        if (provider) {
          const [seedA, seedB] = seededPair(node.id);
          const angle = seedA * TAU;
          const distance = 30 + seedB * 80;
          node.x = provider.x + Math.cos(angle) * distance;
          node.y = provider.y + Math.sin(angle) * distance;
        }
      }
    }
    warmUp(180);
    simulationAlpha = 0.22;
    fit(true);
  }

  function resizeCanvas() {
    const rect = shell.getBoundingClientRect();
    const width = Math.max(1, Math.round(rect.width));
    const height = Math.max(1, Math.round(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (viewport.width === width && viewport.height === height && viewport.dpr === dpr) return;
    const oldWidth = viewport.width;
    const oldHeight = viewport.height;
    viewport = { width, height, dpr };
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    if (oldWidth > 1 && oldHeight > 1 && nodes.size) {
      const sx = width / oldWidth;
      const sy = height / oldHeight;
      for (const node of nodes.values()) {
        node.x *= sx;
        node.y *= sy;
        node.vx = 0;
        node.vy = 0;
        if (node.kind === 'provider' && !node.fixed) {
          node.anchor = { x: node.anchor.x * sx, y: node.anchor.y * sy };
        }
      }
      const anchors = computeAnchors(visibleProviders());
      for (const node of nodes.values()) {
        if (node.kind === 'provider' && !node.fixed && anchors.has(node.id)) {
          node.anchor = { ...anchors.get(node.id) };
        }
      }
      warmUp(70);
      if (!cameraTouched) fitInternal(false);
      else {
        camera.offsetX *= sx;
        camera.offsetY *= sy;
      }
    }
  }

  function edgeGeometry(edge) {
    const a = nodes.get(edge.sourceId);
    const b = nodes.get(edge.targetId);
    if (!a || !b) return null;
    const p0 = toScreen(a.x, a.y);
    const p1 = toScreen(b.x, b.y);
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const length = Math.hypot(dx, dy) || 1;
    const bend = (edge.bend || 0) * length;
    const c = {
      x: (p0.x + p1.x) / 2 - (dy / length) * bend,
      y: (p0.y + p1.y) / 2 + (dx / length) * bend,
    };
    return { p0, c, p1 };
  }

  function quadraticPoint(p0, c, p1, t) {
    const mt = 1 - t;
    return {
      x: mt * mt * p0.x + 2 * mt * t * c.x + t * t * p1.x,
      y: mt * mt * p0.y + 2 * mt * t * c.y + t * t * p1.y,
    };
  }

  function spawnPacket(edge, color, duration, size, requestId = null) {
    if (!edge || packets.length >= 170) return;
    if (!nodes.has(edge.sourceId) || !nodes.has(edge.targetId)) return;
    packets.push({
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      bend: edge.bend || 0,
      start: animationClock,
      duration,
      size,
      color,
      requestId,
      rippleDone: false,
    });
  }

  function requestTrajectory(request) {
    const sessionId = request?.sessionId;
    if (!sessionId) return null;
    const sourceId = `s:${sessionId}`;
    if (!nodes.has(sourceId)) return null;
    const targetId = request.providerId ? `p:${request.providerId}` : null;
    if (targetId && nodes.has(targetId)) {
      if (nodes.get(sourceId).providerNodeId === targetId) {
        return primaryEdgeBySession.get(sessionId) || null;
      }
      const sign = hashString(`req:${sessionId}`) % 2 === 0 ? 1 : -1;
      const magnitude = 0.12 + (hashString(`rb:${sessionId}`) % 6) * 0.018;
      return { sourceId, targetId, bend: sign * magnitude };
    }
    return primaryEdgeBySession.get(sessionId) || null;
  }

  function triggerRequest(request) {
    const edge = requestTrajectory(request);
    if (!edge) return;
    spawnPacket(edge, requestColor(request, false), 1050, 3.6, request.id);
  }

  function updateEffects(now) {
    const active = state.data?.requests?.active || [];
    const stillActive = new Set();
    for (const request of active) {
      if (!request.sessionId) continue;
      const edge = requestTrajectory(request);
      if (!edge) continue;
      stillActive.add(request.id);
      let nextAt = activeSpawnAt.get(request.id);
      if (nextAt === undefined) {
        nextAt = now + 50;
        activeSpawnAt.set(request.id, nextAt);
      }
      if (now >= nextAt) {
        spawnPacket(edge, requestColor(request, true), 1150, 4.2, request.id);
        const [seed] = seededPair(request.id);
        activeSpawnAt.set(request.id, now + (request.phase === 'queued' ? 1100 : 720 + seed * 420));
      }
    }
    for (const id of [...activeSpawnAt.keys()]) {
      if (!stillActive.has(id)) activeSpawnAt.delete(id);
    }

    for (const packet of packets) {
      if (!packet.rippleDone && now >= packet.start + packet.duration) {
        packet.rippleDone = true;
        if (nodes.has(packet.targetId)) {
          ripples.push({ nodeId: packet.targetId, start: now, duration: 650, color: packet.color });
        }
      }
    }
    packets = packets.filter((packet) => now < packet.start + packet.duration + 150);
    ripples = ripples.filter((ripple) => now < ripple.start + ripple.duration);
    if (ripples.length > 100) ripples = ripples.slice(-100);
  }

  function drawGraph(now) {
    const dpr = viewport.dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewport.width, viewport.height);
    if (!nodes.size) return;

    const rawSelected = state.selected ? selectedNodeId() : null;
    const activeSelected = rawSelected && nodes.has(rawSelected) ? rawSelected : null;
    const focusId = activeSelected || (hoveredNodeId && nodes.has(hoveredNodeId) ? hoveredNodeId : null);
    let focusSet = null;
    if (focusId) {
      focusSet = new Set([focusId]);
      for (const edge of edges) {
        if (edge.sourceId === focusId) focusSet.add(edge.targetId);
        else if (edge.targetId === focusId) focusSet.add(edge.sourceId);
      }
    }

    const hasQuery = Boolean(state.search.trim());
    let searchSet = null;
    if (hasQuery) {
      searchSet = new Set();
      for (const node of nodes.values()) {
        if (!node.searchMatch) continue;
        searchSet.add(node.id);
        if (node.kind === 'provider') {
          for (const other of nodes.values()) {
            if (other.kind === 'session' && other.providerNodeId === node.id) searchSet.add(other.id);
          }
        } else if (node.providerNodeId) {
          searchSet.add(node.providerNodeId);
        }
      }
    }

    const activeSessionIds = new Set(
      (state.data?.requests?.active || []).map((request) => request.sessionId).filter(Boolean),
    );
    const edgeById = new Map(edges.map((edge) => [edge.id, edge]));

    function edgeOpacity(edge) {
      let alpha = edge.kind === 'parent' ? 0.16 : edge.kind === 'sub' ? 0.24 : 0.3;
      if (edge.kind !== 'parent' && edge.sessionId && activeSessionIds.has(edge.sessionId)) alpha = Math.max(alpha, 0.56);
      if (focusSet) {
        const touches = focusSet.has(edge.sourceId) || focusSet.has(edge.targetId);
        alpha = touches ? Math.max(alpha, edge.kind === 'parent' ? 0.32 : 0.64) : 0.05;
      }
      if (searchSet) {
        const both = searchSet.has(edge.sourceId) && searchSet.has(edge.targetId);
        alpha = both ? Math.max(alpha, 0.6) : Math.min(alpha, 0.06);
      }
      return alpha;
    }

    function nodeOpacity(node) {
      let alpha = 1;
      if (focusSet && !focusSet.has(node.id)) alpha *= 0.16;
      if (searchSet && !searchSet.has(node.id)) alpha *= focusSet ? 0.3 : 0.22;
      if (node.kind === 'session' && node.isSubagent) alpha *= 0.9;
      return alpha;
    }

    // Edges: parent links first, then session -> provider links.
    for (const pass of ['parent', 'link']) {
      for (const edge of edges) {
        if ((pass === 'parent') !== (edge.kind === 'parent')) continue;
        const geometry = edgeGeometry(edge);
        if (!geometry) continue;
        const { p0, c, p1 } = geometry;
        const color = pass === 'parent'
          ? '#94a3b8'
          : (nodes.get(edge.targetId)?.color || '#38bdf8');
        const alpha = edgeOpacity(edge);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.quadraticCurveTo(c.x, c.y, p1.x, p1.y);
        ctx.strokeStyle = hexToRgba(color, alpha);
        ctx.lineWidth = edge.kind === 'parent' ? 1 : edge.kind === 'sub' ? 1.1 : 1.45;
        if (edge.kind === 'parent') ctx.setLineDash([3, 6]);
        else if (edge.kind === 'sub') ctx.setLineDash([2, 5]);
        ctx.stroke();
        ctx.restore();
      }
    }

    // Ripples arriving at provider nodes.
    for (const ripple of ripples) {
      const node = nodes.get(ripple.nodeId);
      if (!node) continue;
      const progress = clamp((now - ripple.start) / ripple.duration, 0, 1);
      const screen = toScreen(node.x, node.y);
      const radius = nodeScreenRadius(node) + 4 + progress * 30;
      const alpha = (1 - progress) * 0.5 * nodeOpacity(node);
      if (alpha <= 0.01) continue;
      ctx.save();
      ctx.strokeStyle = hexToRgba(ripple.color, alpha);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, radius, 0, TAU);
      ctx.stroke();
      ctx.restore();
    }

    // Request packets moving along the session -> provider trajectory.
    for (const packet of packets) {
      const geometry = edgeGeometry(packet);
      if (!geometry) continue;
      const raw = (now - packet.start) / packet.duration;
      if (raw < 0 || raw > 1.04) continue;
      const t = clamp(raw, 0, 1);
      const eased = t * t * (3 - 2 * t);
      let alpha = 1;
      if (focusSet && !focusSet.has(packet.sourceId) && !focusSet.has(packet.targetId)) alpha *= 0.1;
      if (searchSet && !(searchSet.has(packet.sourceId) && searchSet.has(packet.targetId))) alpha *= 0.15;
      if (alpha < 0.02) continue;
      for (let k = 4; k >= 1; k--) {
        const tt = Math.max(0, eased - k * 0.03);
        const point = quadraticPoint(geometry.p0, geometry.c, geometry.p1, tt);
        ctx.globalAlpha = alpha * (1 - k / 5) * 0.5;
        ctx.fillStyle = packet.color;
        ctx.beginPath();
        ctx.arc(point.x, point.y, Math.max(0.8, packet.size * (1 - k * 0.13)), 0, TAU);
        ctx.fill();
      }
      const head = quadraticPoint(geometry.p0, geometry.c, geometry.p1, eased);
      ctx.globalAlpha = alpha;
      ctx.save();
      ctx.shadowColor = packet.color;
      ctx.shadowBlur = 14;
      ctx.fillStyle = packet.color;
      ctx.beginPath();
      ctx.arc(head.x, head.y, packet.size, 0, TAU);
      ctx.fill();
      ctx.restore();
      ctx.globalAlpha = 1;
    }

    const orderedNodes = [...nodes.values()].sort((a, b) => {
      if (a.kind === b.kind) return 0;
      return a.kind === 'provider' ? 1 : -1;
    });

    for (const node of orderedNodes) {
      const screen = toScreen(node.x, node.y);
      const radius = nodeScreenRadius(node);
      if (screen.x < -80 || screen.x > viewport.width + 80 || screen.y < -80 || screen.y > viewport.height + 80) continue;
      const alpha = nodeOpacity(node);
      if (alpha <= 0.015) continue;
      const color = node.color;
      const isSelected = activeSelected === node.id;
      const isHovered = hoveredNodeId === node.id;

      if (node.kind === 'provider') {
        const data = node.data || {};
        const pulse = (Number(data.activeRequests) > 0) || node.visibleBusyCount > 0;
        ctx.save();
        ctx.globalAlpha = alpha;

        const glowRadius = radius * 2.5;
        const glow = ctx.createRadialGradient(screen.x, screen.y, radius * 0.5, screen.x, screen.y, glowRadius);
        glow.addColorStop(0, hexToRgba(color, pulse ? 0.34 : 0.2));
        glow.addColorStop(0.55, hexToRgba(color, 0.06));
        glow.addColorStop(1, hexToRgba(color, 0));
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, glowRadius, 0, TAU);
        ctx.fill();

        if (pulse) {
          const phase = (now % 2300) / 2300;
          ctx.strokeStyle = hexToRgba(color, (1 - phase) * 0.42);
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(screen.x, screen.y, radius + 5 + phase * 18, 0, TAU);
          ctx.stroke();
        }

        const body = ctx.createLinearGradient(screen.x - radius, screen.y - radius, screen.x + radius, screen.y + radius);
        body.addColorStop(0, hexToRgba(color, 0.36));
        body.addColorStop(1, 'rgba(8, 13, 26, 0.96)');
        ctx.save();
        ctx.shadowColor = hexToRgba(color, pulse ? 0.8 : 0.42);
        ctx.shadowBlur = pulse ? 26 : 16;
        ctx.fillStyle = body;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, radius, 0, TAU);
        ctx.fill();
        ctx.restore();

        ctx.strokeStyle = hexToRgba(color, 0.92);
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, radius, 0, TAU);
        ctx.stroke();
        ctx.strokeStyle = hexToRgba(color, 0.24);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, radius - 4, 0, TAU);
        ctx.stroke();

        ctx.fillStyle = '#f4f8ff';
        ctx.font = `700 ${Math.round(Math.max(12, radius * 0.62))}px ${FONT_SANS}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(providerLetter(data.name || node.label), screen.x, screen.y + 0.5);

        if (data.type === 'rerouter') {
          const allKeys = state.data?.proxy?.pool?.keys || [];
          const keys = allKeys.filter((key) => key.enabled !== false).slice(0, 8);
          const start = -Math.PI * 0.88;
          const end = -Math.PI * 0.12;
          keys.forEach((key, index) => {
            const angle = keys.length === 1 ? -Math.PI / 2 : start + ((end - start) * index) / (keys.length - 1);
            const kx = screen.x + Math.cos(angle) * (radius + 8);
            const ky = screen.y + Math.sin(angle) * (radius + 8);
            const keyColor = poolKeyColor(key.id, allKeys);
            ctx.save();
            if (key.inFlight > 0) {
              ctx.shadowColor = keyColor;
              ctx.shadowBlur = 10;
            }
            ctx.fillStyle = keyColor;
            ctx.beginPath();
            ctx.arc(kx, ky, 3.2, 0, TAU);
            ctx.fill();
            ctx.restore();
            if (key.quarantined || Number(key.cooldownRemainingMs) > 0) {
              ctx.strokeStyle = key.quarantined ? '#fb7185' : '#fbbf24';
              ctx.lineWidth = 1.3;
              ctx.beginPath();
              ctx.arc(kx, ky, 5.2, 0, TAU);
              ctx.stroke();
            }
          });
        }

        if (isSelected || isHovered) {
          ctx.strokeStyle = isSelected ? 'rgba(255,255,255,0.82)' : hexToRgba(color, 0.6);
          ctx.lineWidth = isSelected ? 1.6 : 1.1;
          ctx.beginPath();
          ctx.arc(screen.x, screen.y, radius + 6, 0, TAU);
          ctx.stroke();
        }

        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.shadowColor = 'rgba(0,0,0,0.92)';
        ctx.shadowBlur = 6;
        ctx.fillStyle = 'rgba(242,247,255,0.96)';
        ctx.font = `600 12.5px ${FONT_SANS}`;
        ctx.fillText(truncateText(node.label, 26), screen.x, screen.y + radius + 12);

        const parts = [`${node.visibleSessionCount} сесс.`];
        if (node.visibleBusyCount) parts.push(`${node.visibleBusyCount} в работе`);
        if (data.type === 'rerouter') {
          const enabledKeys = (state.data?.proxy?.pool?.keys || []).filter((key) => key.enabled !== false).length;
          parts.push(`${enabledKeys} кл.`);
        }
        ctx.font = `500 10px ${FONT_SANS}`;
        ctx.fillStyle = 'rgba(148,168,204,0.95)';
        ctx.fillText(parts.join(' · '), screen.x, screen.y + radius + 28);
        ctx.restore();
        continue;
      }

      // Session node.
      const busy = Boolean(node.busy);
      const hasActiveRequest = node.activeRequestCount > 0;
      const baseAlpha = alpha;
      ctx.save();
      ctx.globalAlpha = baseAlpha;

      if (busy || hasActiveRequest) {
        const phase = ((now + (hashString(node.id) % 900)) % 1900) / 1900;
        ctx.strokeStyle = hexToRgba(hasActiveRequest ? '#38bdf8' : color, (1 - phase) * 0.42);
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, radius + 3 + phase * 10, 0, TAU);
        ctx.stroke();
      }

      if (isSelected || isHovered) {
        ctx.strokeStyle = isSelected ? 'rgba(255,255,255,0.86)' : hexToRgba(color, 0.6);
        ctx.lineWidth = isSelected ? 1.7 : 1.1;
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, radius + 6.5, 0, TAU);
        ctx.stroke();
      }

      if (searchSet && node.searchMatch) {
        const phase = (now % 1600) / 1600;
        ctx.strokeStyle = hexToRgba('#fde68a', 0.72 - phase * 0.4);
        ctx.lineWidth = 1.2;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.arc(screen.x, screen.y, radius + 4.5 + phase * 2.5, 0, TAU);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (busy) {
        ctx.shadowColor = hexToRgba(color, 0.9);
        ctx.shadowBlur = 18;
      } else if (hasActiveRequest) {
        ctx.shadowColor = 'rgba(56,189,248,0.85)';
        ctx.shadowBlur = 16;
      }
      ctx.fillStyle = busy ? color : node.data?.recent ? hexToRgba(color, 0.36) : 'rgba(8,13,27,0.94)';
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, radius, 0, TAU);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = busy ? 'rgba(255,255,255,0.58)' : hexToRgba(color, 0.95);
      ctx.lineWidth = busy ? 1.8 : 1.5;
      ctx.beginPath();
      ctx.arc(screen.x, screen.y, radius, 0, TAU);
      ctx.stroke();

      const showLabel = !node.isSubagent || isSelected || isHovered || (searchSet && node.searchMatch) || camera.scale >= 1.25;
      if (showLabel) {
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.shadowColor = 'rgba(3,7,16,0.96)';
        ctx.shadowBlur = 6;
        ctx.fillStyle = busy ? 'rgba(240,248,255,0.98)' : 'rgba(214,225,246,0.88)';
        const fontSize = node.isSubagent ? 9.5 : 11;
        ctx.font = `${node.isSubagent ? 500 : 540} ${fontSize}px ${FONT_SANS}`;
        const maxWidth = node.isSubagent ? 112 : 158;
        let label = node.label;
        while (label.length > 4 && ctx.measureText(label).width > maxWidth) label = `${label.slice(0, -2)}…`;
        ctx.fillText(label, screen.x, screen.y + radius + (node.isSubagent ? 7 : 9));
      }
      ctx.restore();
    }
  }

  // ---------- Tooltip ----------

  function refreshTooltipContent() {
    if (tooltip.hidden || !hoveredNodeId) return;
    const node = nodes.get(hoveredNodeId);
    if (!node) {
      hideTooltip();
      return;
    }
    if (node.kind === 'provider') {
      const data = node.data || {};
      const type = providerTypeInfo(data);
      const parts = [`${node.visibleSessionCount} сессий`];
      if (node.visibleBusyCount) parts.push(`${node.visibleBusyCount} в работе`);
      if (data.activeRequests) parts.push(`${data.activeRequests} запросов`);
      const lines = [
        el('div', { class: 'tooltip-meta' }, `${type.label} · ${parts.join(' · ')}`),
      ];
      const address = data.baseURL || data.host || data.id;
      if (address) lines.push(el('div', { class: 'tooltip-meta mono' }, truncateText(address, 48)));
      tooltip.replaceChildren(el('div', { class: 'tooltip-title' }, node.label), ...lines);
    } else {
      const data = node.data || {};
      const stateInfo = sessionStateInfo(data);
      const meta = `${data.providerName || data.providerId} · ${shortModel(data.modelId)}`;
      const details = [
        stateInfo.label,
        `${formatTokens(data.tokens?.total || 0)} токенов`,
        data.isSubagent ? 'субагент' : null,
      ].filter(Boolean).join(' · ');
      const lines = [
        el('div', { class: 'tooltip-meta' }, meta),
        el('div', { class: 'tooltip-meta' }, `${details} · ${timeAgo(data.updatedAt)}`),
      ];
      tooltip.replaceChildren(el('div', { class: 'tooltip-title' }, node.label), ...lines);
    }
  }

  function showTooltip(node, sx, sy) {
    tooltip.hidden = false;
    refreshTooltipContent();
    const radius = nodeScreenRadius(node);
    tooltip.classList.remove('is-below');
    tooltip.style.left = `${sx}px`;
    tooltip.style.top = `${Math.max(8, sy - radius - 10)}px`;
    const tooltipRect = tooltip.getBoundingClientRect();
    const shellRect = shell.getBoundingClientRect();
    const relativeTop = tooltipRect.top - shellRect.top;
    if (relativeTop < 8) {
      tooltip.classList.add('is-below');
      tooltip.style.top = `${sy + radius + 12}px`;
    }
    const left = parseFloat(tooltip.style.left) || sx;
    const halfWidth = tooltipRect.width / 2;
    const clampedLeft = clamp(left, halfWidth + 10, Math.max(halfWidth + 10, viewport.width - halfWidth - 10));
    tooltip.style.left = `${clampedLeft}px`;
  }

  function hideTooltip() {
    tooltip.hidden = true;
  }

  function nodeAt(sx, sy) {
    let best = null;
    let bestDistance = Infinity;
    for (const node of nodes.values()) {
      const screen = toScreen(node.x, node.y);
      const radius = nodeScreenRadius(node);
      const hitRadius = node.kind === 'provider' ? radius + 5 : Math.max(radius, 11) + 3;
      const distance = Math.hypot(sx - screen.x, sy - screen.y);
      if (distance <= hitRadius && distance < bestDistance) {
        best = node;
        bestDistance = distance;
      }
    }
    return best;
  }

  function eventPoint(event) {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function updateHover(sx, sy) {
    const node = nodeAt(sx, sy);
    const nextId = node ? node.id : null;
    if (nextId !== hoveredNodeId) {
      hoveredNodeId = nextId;
      if (node) showTooltip(node, sx, sy);
      else hideTooltip();
    } else if (node) {
      showTooltip(node, sx, sy);
    }
    canvas.classList.toggle('is-hovering', Boolean(node));
    return node;
  }

  function onPointerDown(event) {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    const point = eventPoint(event);
    const node = nodeAt(point.x, point.y);
    canvas.setPointerCapture?.(event.pointerId);
    if (node) {
      onSelect?.(node.kind, node.refId);
      drag = {
        mode: 'node',
        nodeId: node.id,
        pointerId: event.pointerId,
        startX: point.x,
        startY: point.y,
        lastX: point.x,
        lastY: point.y,
        moved: false,
        originalFixed: node.fixed,
        originalAnchor: node.kind === 'provider' && node.anchor ? { ...node.anchor } : null,
        offsetX: node.x - toWorld(point.x, point.y).x,
        offsetY: node.y - toWorld(point.x, point.y).y,
      };
      hideTooltip();
    } else {
      drag = {
        mode: 'pan',
        pointerId: event.pointerId,
        startX: point.x,
        startY: point.y,
        lastX: point.x,
        lastY: point.y,
        moved: false,
        startOffsetX: camera.offsetX,
        startOffsetY: camera.offsetY,
      };
    }
  }

  function onPointerMove(event) {
    const point = eventPoint(event);
    if (drag && drag.pointerId === event.pointerId) {
      const dx = point.x - drag.lastX;
      const dy = point.y - drag.lastY;
      const total = Math.hypot(point.x - drag.startX, point.y - drag.startY);
      if (!drag.moved && total > 3) {
        drag.moved = true;
        if (drag.mode === 'node') {
          const node = nodes.get(drag.nodeId);
          if (node) node.fixed = true;
        }
        canvas.classList.add('is-dragging');
      }
      drag.lastX = point.x;
      drag.lastY = point.y;
      if (drag.mode === 'pan') {
        if (drag.moved) {
          camera.offsetX = drag.startOffsetX + (point.x - drag.startX);
          camera.offsetY = drag.startOffsetY + (point.y - drag.startY);
          cameraTarget = null;
          cameraTouched = true;
        }
      } else if (drag.moved) {
        const node = nodes.get(drag.nodeId);
        if (node) {
          const world = toWorld(point.x, point.y);
          node.x = world.x + drag.offsetX;
          node.y = world.y + drag.offsetY;
          node.vx = 0;
          node.vy = 0;
          if (node.kind === 'provider') node.anchor = { x: node.x, y: node.y };
          simulationAlpha = 0.72;
          hideTooltip();
        }
      }
      return;
    }
    if (!drag) updateHover(point.x, point.y);
  }

  function finishDrag(event, cancelled = false) {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const point = eventPoint(event);
    const finished = drag;
    drag = null;
    canvas.classList.remove('is-dragging');
    try {
      canvas.releasePointerCapture?.(event.pointerId);
    } catch {
      // Pointer capture may already be released.
    }
    if (finished.mode === 'pan' && !finished.moved && !cancelled) {
      onClearSelection?.();
      hideTooltip();
    } else if (finished.mode === 'node') {
      const node = nodes.get(finished.nodeId);
      if (node && !finished.moved) {
        node.fixed = finished.originalFixed;
        if (node.kind === 'provider' && finished.originalAnchor) node.anchor = finished.originalAnchor;
      }
      if (!cancelled) updateHover(point.x, point.y);
    }
  }

  function onWheel(event) {
    event.preventDefault();
    const point = eventPoint(event);
    const factor = Math.exp(-event.deltaY * 0.0012);
    const nextScale = clamp(camera.scale * factor, 0.25, 3.2);
    const world = toWorld(point.x, point.y);
    camera.scale = nextScale;
    camera.offsetX = point.x - world.x * nextScale;
    camera.offsetY = point.y - world.y * nextScale;
    cameraTarget = null;
    cameraTouched = true;
  }

  function updateCameraAnimation() {
    if (!cameraTarget) return;
    const k = 0.16;
    camera.scale += (cameraTarget.scale - camera.scale) * k;
    camera.offsetX += (cameraTarget.offsetX - camera.offsetX) * k;
    camera.offsetY += (cameraTarget.offsetY - camera.offsetY) * k;
    if (
      Math.abs(cameraTarget.scale - camera.scale) < 0.001 &&
      Math.abs(cameraTarget.offsetX - camera.offsetX) < 0.2 &&
      Math.abs(cameraTarget.offsetY - camera.offsetY) < 0.2
    ) {
      camera.scale = cameraTarget.scale;
      camera.offsetX = cameraTarget.offsetX;
      camera.offsetY = cameraTarget.offsetY;
      cameraTarget = null;
    }
  }

  function frame(ts) {
    if (!initialized) return;
    const dt = Math.min(60, Math.max(0, ts - lastFrameTs));
    lastFrameTs = ts;
    if (!paused) {
      animationClock += dt;
      if (simulationAlpha > 0.02) {
        physicsStep(0.86);
        simulationAlpha *= 0.965;
      }
      updateEffects(animationClock);
    }
    updateCameraAnimation();
    drawGraph(animationClock);
    rafId = requestAnimationFrame(frame);
  }

  function init() {
    resizeCanvas();
    const observer = new ResizeObserver(() => resizeCanvas());
    observer.observe(shell);
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', (event) => finishDrag(event, false));
    canvas.addEventListener('pointercancel', (event) => finishDrag(event, true));
    canvas.addEventListener('pointerleave', () => {
      if (drag) return;
      hoveredNodeId = null;
      hideTooltip();
      canvas.classList.remove('is-hovering');
    });
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', (event) => {
      const point = eventPoint(event);
      if (!nodeAt(point.x, point.y)) fit(true);
    });
    initialized = true;
    lastFrameTs = performance.now();
    rafId = requestAnimationFrame(frame);
  }

  function zoomBy(factor) {
    const centerX = viewport.width / 2;
    const centerY = viewport.height / 2;
    const world = toWorld(centerX, centerY);
    const nextScale = clamp(camera.scale * factor, 0.25, 3.2);
    cameraTarget = {
      scale: nextScale,
      offsetX: centerX - world.x * nextScale,
      offsetY: centerY - world.y * nextScale,
    };
    cameraTouched = true;
  }

  function ensureVisible(nodeId) {
    const node = nodes.get(nodeId);
    if (!node) return;
    const screen = toScreen(node.x, node.y);
    const marginX = 80;
    const marginTop = 90;
    const marginBottom = 80;
    if (
      screen.x < marginX ||
      screen.x > viewport.width - marginX ||
      screen.y < marginTop ||
      screen.y > viewport.height - marginBottom
    ) {
      cameraTarget = {
        scale: camera.scale,
        offsetX: camera.offsetX + (viewport.width / 2 - screen.x),
        offsetY: camera.offsetY + (viewport.height / 2 - screen.y),
      };
      cameraTouched = true;
    }
  }

  function refreshSearch() {
    updateSearchFlags();
  }

  function getSearchMatchCount() {
    if (!state.search.trim()) return 0;
    let count = 0;
    for (const node of nodes.values()) {
      if (node.searchMatch) count++;
    }
    return count;
  }

  function clearHover() {
    hoveredNodeId = null;
    hideTooltip();
    canvas.classList.remove('is-hovering');
  }

  function setPaused(value) {
    paused = Boolean(value);
  }

  function stop() {
    initialized = false;
    cancelAnimationFrame(rafId);
  }

  return {
    init,
    stop,
    syncLayout,
    fit,
    relayout,
    resizeCanvas,
    zoomBy,
    ensureVisible,
    triggerRequest,
    refreshSearch,
    getSearchMatchCount,
    clearHover,
    setPaused,
    getNodeScreenPosition(nodeId) {
      const node = nodes.get(nodeId);
      if (!node) return null;
      return toScreen(node.x, node.y);
    },
  };
}
