import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {resolveIndex, searchEntries} from '../src/model/queries.js';
import {readSample} from '../src/model/schema.js';
import {findIssues, ReviewSession, tally} from '../src/model/session.js';
import {evaluateBudget, groupStats, normalizeBudget} from '../src/lab/budget.js';
import {captureResourceReceipt} from '../src/lab/receipt.js';
import {applyPacket, createPacket, listRows, readPacket} from '../src/handoff/packet.js';
import {dividePages} from '../src/handoff/pages.js';
import {
  arriveStation, completeTrail, describeTrail, interruptTrail, missStation, readTrail, startTrail,
  summarizeTrail
} from '../src/lab/trail.js';

const payload = JSON.parse(await readFile(new URL('../samples/estuary.json', import.meta.url), 'utf8'));
const sample = readSample(payload);

function memoryStore() {
  const data = new Map();
  return {
    getItem(key) {
      return data.get(key);
    },
    setItem(key, value) {
      data.set(key, value);
    }
  };
}

test('样张包含合法站位，拒绝重复条目号', () => {
  assert.equal(sample.groups.length, 4);
  assert.ok(sample.groups.every(group => group.entries.length === 36));
  const invalid = structuredClone(payload);
  invalid.groups[0].entries[1].id = invalid.groups[0].entries[0].id;
  assert.throws(() => readSample(invalid), /条目编号冲突/);
});

test('审改保留源稿，保存记录后可在同一版次复开', () => {
  const store = memoryStore();
  const session = new ReviewSession(sample, store);
  const original = session.group.entries[0];
  assert.equal(session.update('S01', 'value', ' 30.91 '), true);
  assert.equal(session.working(original).value, '30.91');
  assert.equal(original.value, '29.00');
  assert.equal(session.update('S01', 'disposition', 'accepted'), false);
  assert.equal(session.selectGroup('velocity'), true);
  const reopened = new ReviewSession(sample, store);
  assert.equal(reopened.groupId, 'velocity');
  reopened.selectGroup('salinity');
  assert.equal(reopened.working(original).value, '30.91');
  reopened.reset();
  assert.equal(reopened.working(original).value, original.value);
});

test('当前组和跨组检索按审改结果找条目', () => {
  const session = new ReviewSession(sample);
  assert.equal(resolveIndex('００３', session.viewEntries).id, 'S03');
  assert.equal(resolveIndex('s17', session.viewEntries).id, 'S17');
  assert.equal(resolveIndex('37', session.viewEntries), null);
  assert.equal(tally(session, session.group.entries).total, 36);
  assert.equal(findIssues(session, 'all').length, 16);
  session.update('S02', 'note', '回查专用字样');
  assert.equal(searchEntries(session, '盐度 回查专用字样')[0].entry.id, 'S02');
});

test('交接包可回读工作值，分页恰好覆盖条目', () => {
  const session = new ReviewSession(sample);
  session.update('S05', 'unit', 'mS/cm');
  const questions = listRows(session, 'question');
  const pages = dividePages(questions, session.layout);
  assert.deepEqual(pages.flatMap(page => page.ids), ['S05', 'S14', 'S23', 'S32']);
  const packet = createPacket(session, {scope: 'question', evaluation: null, pages});
  const receiver = new ReviewSession(sample);
  const parsed = readPacket(packet, sample);
  const resume = applyPacket(receiver, parsed);
  assert.equal(resume.entryId, 'S01');
  assert.equal(receiver.working(receiver.group.entries[4]).unit, 'mS/cm');
  assert.throws(() => readPacket({...packet, proof: {id: 'different'}}, sample), /版次不符/);
});

test('切组预算接受实测列表并汇总，各资源保留可核查体积', () => {
  const samples = [
    {settled: 20, longTasks: []},
    {settled: 40, longTasks: [{duration: 55}]}
  ];
  assert.equal(normalizeBudget('3'), 8);
  assert.equal(evaluateBudget([], 40).pass, null);
  assert.equal(evaluateBudget(samples, 40).pass, true);
  assert.equal(evaluateBudget(samples, 39.9).pass, false);
  assert.deepEqual(groupStats(samples), {count: 2, median: 30, max: 40, longTasks: 1});
  const receipt = captureResourceReceipt({
    origin: 1730000000000,
    age: 22,
    resources: [
      {path: '/assets/app.js', start: 1, duration: 2, decoded: 141, transfer: 400},
      {path: '/assets/other.js', start: 4, duration: 3, decoded: 35, transfer: 0}
    ]
  }, 'salinity');
  assert.equal(receipt.deliveredCount, 1);
  assert.equal(receipt.decodedBytes, 176);
  assert.equal(receipt.entries[1].delivery, '缓存或复用');
});

test('焦点试走逐站记录停靠，视图变化时交代未到目标', () => {
  const entries = sample.groups[0].entries.slice(0, 6);
  const trail = startTrail({
    groupId: 'salinity',
    groupLabel: '盐度',
    view: 'salinity/all/all',
    entries,
    field: 'value',
    startedAt: '2026-12-12T00:00:00.000Z'
  });
  assert.equal(trail.total, 6);
  assert.equal(trail.status, 'running');
  arriveStation(trail, 1, {caption: 'S01 拟改值', field: 'value', durationMs: 12.34});
  arriveStation(trail, 2, {caption: 'S02 拟改值', field: 'value', durationMs: 8});
  assert.match(describeTrail(trail), /试走中 · 已到达 2 \/ 6/);

  interruptTrail(trail, {reason: 'view-changed', endedAt: '2026-12-12T00:00:01.000Z', durationMs: 1000});
  assert.equal(trail.status, 'interrupted');
  assert.equal(trail.interruptedAt, 3);
  assert.equal(trail.stations[2].entryId, 'S03');
  assert.equal(trail.stations[2].state, 'unreached');
  assert.equal(trail.stations[2].reason, 'view-changed');
  assert.equal(trail.stations[3].state, 'skipped');
  assert.equal(trail.landedCount, 2);
  const summary = summarizeTrail(trail);
  assert.deepEqual(summary.unreached.map(station => station.entryId), ['S03']);
  assert.equal(summary.skipped, 3);
  assert.match(describeTrail(trail), /试走中断，第 3 站 S03 未到（视图在试走途中变化）/);
  assert.match(describeTrail(trail), /到达 2 \/ 6/);
});

test('未命中的目标单独记为未到达，全部走完才算完成', () => {
  const trail = startTrail({
    groupId: 'salinity', groupLabel: '盐度', view: 'v', entries: sample.groups[0].entries.slice(0, 2)
  });
  arriveStation(trail, 1, {caption: 'S01 拟改值', durationMs: 4});
  missStation(trail, 2, 'target-missing', 0);
  completeTrail(trail, {endedAt: '2026-12-12T00:00:02.000Z', durationMs: 20});
  assert.equal(trail.status, 'completed');
  const summary = summarizeTrail(trail);
  assert.equal(summary.landed, 1);
  assert.deepEqual(summary.unreached.map(station => station.entryId), ['S02']);
  assert.match(describeTrail(trail), /试走完成，到达 1 \/ 2，未到 S02/);
});

test('试走中导出时轨迹仍在进行，接收端能看出这一轮未结束', () => {
  const trail = startTrail({
    groupId: 'salinity', groupLabel: '盐度', view: '盐度 / 全部状态 / 全部校核字段',
    entries: sample.groups[0].entries.slice(0, 6), startedAt: 'a'
  });
  arriveStation(trail, 1, {caption: 'S01 拟改值', durationMs: 2});
  const received = readTrail(JSON.parse(JSON.stringify(trail)));
  assert.equal(received.status, 'running');
  assert.equal(received.landedCount, 1);
  assert.equal(received.stations.filter(station => station.state === 'pending').length, 5);
  assert.match(describeTrail(received), /试走中 · 已到达 1 \/ 6/);
});

test('交接包携带逐站轨迹，接收端复核仍能看到中断站', () => {
  const session = new ReviewSession(sample);
  const entries = session.viewEntries.slice(0, 6);
  const trail = startTrail({
    groupId: 'salinity', groupLabel: '盐度', view: 'salinity/all/all', entries, startedAt: 'a'
  });
  arriveStation(trail, 1, {caption: 'S01 拟改值', durationMs: 3});
  interruptTrail(trail, {reason: 'manual', endedAt: 'b', durationMs: 30});
  session.lastTrail = trail;
  const packet = createPacket(session, {
    scope: 'all', evaluation: null, pages: dividePages(listRows(session, 'all'), session.layout)
  });
  assert.equal(packet.focusTrail.status, 'interrupted');
  const parsed = readPacket(JSON.parse(JSON.stringify(packet)), sample);
  assert.equal(parsed.trail.stations[1].entryId, 'S02');
  assert.equal(parsed.trail.stations[1].state, 'unreached');
  assert.equal(parsed.trail.stations[1].reason, 'manual');
  assert.equal(parsed.trail.landedCount, 1);
  const receiver = new ReviewSession(sample);
  applyPacket(receiver, parsed);
  assert.equal(receiver.importedTrail.status, 'interrupted');
  assert.equal(receiver.lastTrail, null);

  const legacy = JSON.parse(JSON.stringify(packet));
  legacy.focusTrail = [{entryId: 'S01'}];
  assert.equal(readPacket(legacy, sample).trail, null);
  assert.equal(readTrail(null), null);
});
