export const FOCUS_TRAIL_FORMAT = 'accessible-focus-cost/focus-trail@1';

const REASON_LABELS = {
  manual: '手动移开焦点',
  stopped: '手动停止试走',
  'view-changed': '视图在试走途中变化',
  'target-missing': '目标控件不在当前视图',
  'focus-failed': '焦点未能落入目标',
  'no-entries': '当前视图没有可试走条目',
  reset: '重开样张',
  replaced: '开始了新的试走'
};

const STATE_LABELS = {
  pending: '待走',
  landed: '已到达',
  unreached: '未到达',
  skipped: '未尝试'
};

function round(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

function stationAt(trail, index) {
  return trail.stations.find(station => station.index === index) ?? null;
}

function recount(trail) {
  trail.landedCount = trail.stations.filter(station => station.state === 'landed').length;
}

function ids(stations) {
  return stations.map(station => station.entryId).join('、');
}

export function reasonLabel(reason) {
  return REASON_LABELS[reason] ?? reason ?? '原因未记录';
}

export function stationStateLabel(state) {
  return STATE_LABELS[state] ?? '未知';
}

export function startTrail({groupId, groupLabel, view, entries, field = 'value', startedAt}) {
  const stations = entries.map((entry, index) => ({
    index: index + 1,
    entryId: entry.id,
    field,
    state: 'pending',
    caption: null,
    durationMs: null,
    reason: null
  }));
  return {
    format: FOCUS_TRAIL_FORMAT,
    groupId,
    groupLabel,
    view,
    field,
    total: stations.length,
    startedAt,
    endedAt: null,
    durationMs: null,
    status: 'running',
    reason: null,
    interruptedAt: null,
    landedCount: 0,
    stations
  };
}

export function arriveStation(trail, index, {caption, field, durationMs}) {
  const station = stationAt(trail, index);
  if (!station) return trail;
  station.state = 'landed';
  station.caption = caption ?? null;
  station.field = field ?? station.field;
  station.durationMs = round(durationMs);
  station.reason = null;
  recount(trail);
  return trail;
}

export function missStation(trail, index, reason, durationMs) {
  const station = stationAt(trail, index);
  if (!station) return trail;
  station.state = 'unreached';
  station.durationMs = round(durationMs);
  station.reason = reason;
  recount(trail);
  return trail;
}

export function interruptTrail(trail, {reason, at = null, endedAt, durationMs}) {
  if (!trail || trail.status !== 'running') return trail;
  const firstPending = trail.stations.find(station => station.state === 'pending');
  const target = at == null ? firstPending?.index ?? null : at;
  trail.status = 'interrupted';
  trail.reason = reason;
  trail.interruptedAt = target;
  for (const station of trail.stations) {
    if (station.state !== 'pending') continue;
    if (station.index === target) {
      station.state = 'unreached';
      station.reason = reason;
    } else if (target != null && station.index > target) {
      station.state = 'skipped';
    }
  }
  trail.endedAt = endedAt ?? null;
  trail.durationMs = round(durationMs);
  recount(trail);
  return trail;
}

export function completeTrail(trail, {endedAt, durationMs}) {
  if (!trail || trail.status !== 'running') return trail;
  trail.status = 'completed';
  trail.endedAt = endedAt ?? null;
  trail.durationMs = round(durationMs);
  recount(trail);
  return trail;
}

const STATES = new Set(Object.keys(STATE_LABELS));

export function readTrail(value, {groupId, groupLabel} = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.format !== FOCUS_TRAIL_FORMAT || !Array.isArray(value.stations)) return null;
  const stations = value.stations
    .filter(station => typeof station?.entryId === 'string' && Number.isSafeInteger(station.index))
    .map(station => ({
      index: station.index,
      entryId: station.entryId,
      field: typeof station.field === 'string' ? station.field : 'value',
      state: STATES.has(station.state) ? station.state : 'skipped',
      caption: typeof station.caption === 'string' ? station.caption : null,
      durationMs: Number.isFinite(station.durationMs) ? station.durationMs : null,
      reason: typeof station.reason === 'string' ? station.reason : null
    }))
    .sort((a, b) => a.index - b.index);
  const landedCount = stations.filter(station => station.state === 'landed').length;
  return {
    format: FOCUS_TRAIL_FORMAT,
    groupId: typeof value.groupId === 'string' ? value.groupId : groupId ?? null,
    groupLabel: typeof value.groupLabel === 'string' ? value.groupLabel : groupLabel ?? null,
    view: typeof value.view === 'string' ? value.view : '',
    field: typeof value.field === 'string' ? value.field : 'value',
    total: stations.length,
    startedAt: typeof value.startedAt === 'string' ? value.startedAt : null,
    endedAt: typeof value.endedAt === 'string' ? value.endedAt : null,
    durationMs: Number.isFinite(value.durationMs) ? value.durationMs : null,
    status: ['completed', 'interrupted', 'running'].includes(value.status) ? value.status : 'interrupted',
    reason: typeof value.reason === 'string' ? value.reason : null,
    interruptedAt: Number.isSafeInteger(value.interruptedAt) ? value.interruptedAt : null,
    landedCount,
    stations
  };
}

export function summarizeTrail(trail) {
  if (!trail || Array.isArray(trail)) {
    return {
      status: 'none', total: 0, landed: 0, unreached: [], skipped: 0,
      reason: null, interruptedAt: null, interruptedStation: null
    };
  }
  const unreached = trail.stations.filter(station => station.state === 'unreached');
  const skipped = trail.stations.filter(station => station.state === 'skipped');
  const interruptedStation = trail.interruptedAt == null ? null : stationAt(trail, trail.interruptedAt);
  return {
    status: trail.status,
    total: trail.total,
    landed: trail.landedCount,
    unreached,
    skipped: skipped.length,
    reason: trail.reason,
    interruptedAt: trail.interruptedAt,
    interruptedStation
  };
}

export function describeTrail(trail) {
  if (!trail || Array.isArray(trail)) return '还没有试走。';
  const summary = summarizeTrail(trail);
  if (summary.total === 0) return '当前视图没有可试走条目。';
  if (summary.status === 'running') {
    return '试走中 · 已到达 ' + summary.landed + ' / ' + summary.total;
  }
  if (summary.status === 'completed') {
    if (!summary.unreached.length) {
      const last = [...trail.stations].reverse().find(station => station.state === 'landed');
      return '试走完成 ' + summary.landed + ' / ' + summary.total +
        (last ? '，最后停在 ' + last.entryId : '');
    }
    return '试走完成，到达 ' + summary.landed + ' / ' + summary.total +
      '，未到 ' + ids(summary.unreached);
  }
  if (summary.status === 'interrupted') {
    const target = summary.interruptedStation;
    const where = target
      ? '第 ' + target.index + ' 站 ' + target.entryId + ' 未到'
      : '第 ' + summary.interruptedAt + ' 站未到';
    const earlier = summary.unreached.filter(station => station !== target);
    const elsewhere = earlier.length ? '；另有未到 ' + ids(earlier) : '';
    return '试走中断，' + where + '（' + reasonLabel(summary.reason) + '）' + elsewhere +
      '，到达 ' + summary.landed + ' / ' + summary.total;
  }
  return '试走状态未记录';
}
