import {FIELD_LABELS} from '../model/schema.js';
import {byteLabel, element, table, timeLabel} from '../ui/dom.js';
import {describeTrail, reasonLabel, stationStateLabel, summarizeTrail} from '../lab/trail.js';

function summarizeRecords(records) {
  let annotations = 0;
  let questions = 0;
  let changes = 0;
  for (const record of records) {
    if (record.disposition === 'question') questions++;
    const note = record.fields.find(field => field.name === 'note');
    if (note?.proposed.trim()) annotations++;
    if (record.fields.some(field => field.original !== field.proposed)) changes++;
  }
  return {annotations, questions, changes};
}

function describePagination(records, pages) {
  const distributed = pages.flatMap(page => page.ids);
  const equalLength = records.length === distributed.length;
  const consistent = equalLength && records.every((record, index) => record.id === distributed[index]);
  return consistent ? '页次顺序与交接条目一致' : '交接条目与页次顺序不一致';
}

function resourceReview(receipt) {
  if (!receipt) return element('p', {class: 'muted'}, '交接包未附本次实验资源收据。');
  const rows = receipt.entries.map(entry => [
    entry.path,
    timeLabel(entry.startedMs),
    byteLabel(entry.bytes),
    entry.delivery
  ]);
  const caption = receipt.entries.length + ' 项，解码 ' + byteLabel(receipt.decodedBytes) +
    '，传输 ' + byteLabel(receipt.transferredBytes);
  const scope = '采于 ' + receipt.groupId + ' · ' +
    new Intl.DateTimeFormat('zh-CN', {timeStyle: 'medium'}).format(new Date(receipt.gatheredAt));
  const unknown = receipt.unmeasurableCount
    ? element('p', {}, receipt.unmeasurableCount + ' 项缺少内容体积') : null;
  return element('details', {class: 'handoff-resources'},
    element('summary', {}, '实验资源收据'),
    element('p', {}, caption),
    element('p', {class: 'muted'}, scope),
    unknown,
    rows.length && table(['路径', '开始', '内容体积', '交付状态'], rows)
  );
}

export function trailRows(trail) {
  return trail.stations.map(station => [
    station.index,
    station.entryId,
    stationStateLabel(station.state),
    station.state === 'landed' ? station.caption ?? station.field : '—',
    station.durationMs == null ? '—' : timeLabel(station.durationMs),
    station.reason ? reasonLabel(station.reason) : '—'
  ]);
}

export function trailReview(trail) {
  if (!trail) {
    return element('div', {class: 'handoff-trail', dataset: {handoffTrail: 'empty'}},
      element('p', {class: 'muted'}, '交接包未附焦点试走轨迹。')
    );
  }
  const summary = summarizeTrail(trail);
  const interrupted = summary.interruptedStation;
  const facts = [
    element('li', {}, '来源 ' + (trail.groupLabel ?? trail.groupId ?? '未记录') +
      ' · 视图 ' + (trail.view || '未记录') +
      ' · 字段 ' + (FIELD_LABELS[trail.field] ?? trail.field)),
    element('li', {}, '停在 ' + summary.landed + ' / ' + summary.total +
      ' 站' + (trail.durationMs == null ? '' : '，全程 ' + timeLabel(trail.durationMs))),
    summary.unreached.length
      ? element('li', {}, '未到：' + summary.unreached.map(station =>
        station.entryId + '（第 ' + station.index + ' 站' + (station.reason ? '，' +
          reasonLabel(station.reason) : '') + '）').join('；'))
      : element('li', {}, '所有记录站点均已到达'),
    summary.skipped
      ? element('li', {}, '另 ' + summary.skipped + ' 站因中断未尝试')
      : null,
    trail.status === 'interrupted'
      ? element('li', {class: 'trail-interruption'}, '中断于 ' +
        (interrupted ? '第 ' + interrupted.index + ' 站 ' + interrupted.entryId : '第 ' +
          summary.interruptedAt + ' 站') + ' · ' + reasonLabel(trail.reason))
      : null,
    trail.status === 'running'
      ? element('li', {class: 'trail-interruption'}, '导出时试走仍在进行，以下为当时进度')
      : null
  ].filter(Boolean);
  return element('div', {class: 'handoff-trail', dataset: {handoffTrail: trail.status}},
    element('p', {class: 'trail-summary', dataset: {trailSummary: ''}}, describeTrail(trail)),
    element('ul', {class: 'trail-facts'}, facts),
    table(['站', '目标', '结果', '实际停靠', '用时', '说明'], trailRows(trail),
      '逐站停靠复核')
  );
}

export function reviewHandoff(records, pages, receipt, trail) {
  const stats = summarizeRecords(records);
  return element('div', {},
    element('ul', {class: 'handoff-check-list'},
      element('li', {}, records.length + ' 条待交接，含 ' + stats.questions + ' 条疑点'),
      element('li', {}, stats.changes + ' 条拟改与原值不同，' + stats.annotations + ' 条附校注'),
      element('li', {}, describePagination(records, pages))
    ),
    trailReview(trail),
    resourceReview(receipt)
  );
}
