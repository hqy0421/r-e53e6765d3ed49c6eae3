import {describeFocus, fieldTarget, focusEntry} from '../editor/focus.js';
import {FIELD_MODES, VIEWS, visibleFields} from '../model/schema.js';
import {button, element, field, text} from '../ui/dom.js';
import {createFrameClock, navigationDuration, observedTasks, resourceSnapshot} from './clock.js';
import {inspectNeighbors, snapshotLayout} from './geometry.js';
import {DEFAULT_BUDGET, describeBudget, evaluateBudget, normalizeBudget} from './budget.js';
import {createLabReport} from './report.js';
import {captureResourceReceipt} from './receipt.js';
import {
  arriveStation, completeTrail, describeTrail, interruptTrail, missStation, startTrail
} from './trail.js';

const WALK_LENGTH = 6;
const STOP_PRIORITY = {manual: 1, reset: 2, replaced: 2, stopped: 2, 'view-changed': 3};

function nextFrame() {
  return new Promise(resolve => requestAnimationFrame(resolve));
}

function labelOf(choices, key) {
  return choices.find(([choice]) => choice === key)?.[1] ?? key;
}

function viewKey(session) {
  return [
    session.group.label,
    labelOf(VIEWS, session.filter),
    labelOf(FIELD_MODES, session.fieldMode)
  ].join(' / ');
}

function walkField(session) {
  const fields = visibleFields(session.fieldMode);
  return fields.includes('value') ? 'value' : fields[0] ?? 'value';
}

export function createLab({session, sheet, switchGroup, notice, activity, onTrailChange}) {
  const tasks = observedTasks();
  const clock = createFrameClock(tasks);
  const report = createLabReport();
  let lastSamples = [];
  let running = false;
  let budget = null;
  let lastProofFocus = null;
  let walkRun = null;

  sheet.grid.addEventListener('focusin', event => {
    const focus = describeFocus(event.target);
    if (focus?.source === 'working') lastProofFocus = focus;
  });

  // 试走进行时，凡不是由试走本身移入的焦点都会停下自动推进，
  // 这样手动移开后不会再被夺回下一站。
  document.addEventListener('focusin', event => {
    if (!walkRun || walkRun.applying) return;
    if (event.target === walkRun.expected) return;
    // 点「停止试走」本身不算移开焦点，交由按钮自己记成手动停止。
    if (event.target === walkButton) return;
    walkRun.stop('manual');
  }, true);

  function reading() {
    return {
      groupId: session.groupId,
      groupLabel: session.group.label,
      layout: snapshotLayout(sheet)
    };
  }

  async function measure(ids) {
    if (running) return;
    running = true;
    runNext.disabled = true;
    series.disabled = true;
    report.pending();
    try {
      const currentRuns = ids.map(id => {
        const title = session.sample.groups.find(group => group.id === id).label;
        return clock.measure({id, title}, () => switchGroup(id, {silent: true}), reading);
      });
      lastSamples = await Promise.all(currentRuns);
      report.samples(lastSamples, tasks.supported);
      report.layout(snapshotLayout(sheet));
      activity.add('完成 ' + lastSamples.length + ' 次切组记录');
      notice.tell('切组记录已更新');
    } finally {
      running = false;
      runNext.disabled = false;
      series.disabled = false;
    }
  }

  function measureNext() {
    return measure([session.groupAfter(1).id]);
  }

  function measureSeries() {
    const ids = [1, 2, 3].map(offset => session.groupAfter(offset).id);
    return measure(ids);
  }

  function recordLayout() {
    const layout = snapshotLayout(sheet);
    report.layout(layout);
    notice.tell('已测当前版面：' + layout.controls + ' 个控件');
    activity.add('记录了 ' + session.group.label + ' 的版面和控件');
  }

  function recordNeighbors() {
    const result = inspectNeighbors(session.viewEntries, lastProofFocus, sheet.grid);
    report.neighbors(result);
    if (result) notice.tell('已核对 ' + result.anchor + ' 的邻格');
  }

  // 进度写入状态栏（本身就是 aria-live），结束摘要再通过会话通知播报一次。
  function paintWalk(message) {
    const trail = walkRun?.trail ?? session.lastTrail;
    report.walk(trail);
    text(walkStatus, message);
    onTrailChange?.();
  }

  function progressMessage(run) {
    const station = run.trail.stations[run.attempting];
    if (!station) return describeTrail(run.trail);
    const progress = ' · 已到达 ' + run.trail.landedCount + ' / ' + run.trail.total + ' 站';
    if (station.state === 'unreached') {
      return '试走中 · 第 ' + station.index + ' 站 ' + station.entryId + ' 未到达' + progress;
    }
    if (station.state === 'landed') {
      return '试走中 · 第 ' + station.index + ' 站已停靠 ' + station.entryId + progress;
    }
    return '试走中 · 第 ' + station.index + ' / ' + run.trail.total + ' 站 · 当前 ' +
      station.entryId + progress;
  }

  function finishRun(run, reason) {
    const now = performance.now();
    const pending = run.trail.stations.some(station => station.state === 'pending');
    if (reason && pending) {
      interruptTrail(run.trail, {
        reason,
        endedAt: new Date().toISOString(),
        durationMs: now - run.started
      });
    } else {
      completeTrail(run.trail, {
        endedAt: new Date().toISOString(),
        durationMs: now - run.started
      });
    }
    const summary = describeTrail(run.trail);
    if (run.discard) return;
    paintWalk(summary);
    notice.tell(summary);
    activity.add('试走焦点 ' + run.trail.total + ' 处 · ' + summary);
  }

  async function walk() {
    if (walkRun) {
      walkRun.stop('stopped');
      return;
    }
    const entries = session.viewEntries.slice(0, WALK_LENGTH);
    const fieldName = walkField(session);
    const noTargets = entries.length === 0;
    const run = {
      trail: startTrail({
        groupId: session.groupId,
        groupLabel: session.group.label,
        view: viewKey(session),
        entries,
        field: fieldName,
        startedAt: new Date().toISOString()
      }),
      attempting: 0,
      started: performance.now(),
      applying: false,
      stopped: false,
      reason: null,
      expected: null,
      stop(reason) {
        if (!STOP_PRIORITY[reason]) return;
        if (!run.stopped || STOP_PRIORITY[reason] > STOP_PRIORITY[run.reason]) {
          run.stopped = true;
          run.reason = reason;
        }
      }
    };
    walkRun = run;
    session.lastTrail = run.trail;
    text(walkButton, '停止试走');
    paintWalk('试走中 · 0 / ' + run.trail.total + ' 站');

    for (let index = 0; index < run.trail.stations.length; index++) {
      if (run.stopped) break;
      const station = run.trail.stations[index];
      run.attempting = index;
      run.expected = fieldTarget(sheet.grid, station.entryId, station.field);
      paintWalk(progressMessage(run));
      if (!run.expected) {
        missStation(run.trail, station.index, 'target-missing', 0);
        paintWalk(progressMessage(run));
        continue;
      }
      const begin = performance.now();
      run.applying = true;
      const landed = focusEntry(sheet.grid, station.entryId, station.field);
      run.applying = false;
      const duration = performance.now() - begin;
      if (!landed || document.activeElement !== run.expected) {
        missStation(run.trail, station.index, 'focus-failed', duration);
        paintWalk(progressMessage(run));
        continue;
      }
      const focus = describeFocus(run.expected);
      arriveStation(run.trail, station.index, {
        caption: focus?.caption,
        field: focus?.field,
        durationMs: duration
      });
      paintWalk(progressMessage(run));
      await nextFrame();
      if (run.stopped) break;
      if (document.activeElement !== run.expected) run.stop('manual');
    }

    finishRun(run, noTargets ? 'no-entries' : run.stopped ? (run.reason ?? 'manual') : null);
    if (walkRun === run) {
      walkRun = null;
      text(walkButton, '试走六处焦点');
    }
  }

  // 视图在试走途中变化（切组、筛选、校核字段、版式）时，交代目标未到并结束这一轮。
  function viewChanged() {
    walkRun?.stop('view-changed');
  }

  function checkBudget() {
    const limit = normalizeBudget(budgetInput.value);
    budgetInput.value = String(limit);
    budget = evaluateBudget(lastSamples, limit);
    text(budgetStatus, describeBudget(budget));
    activity.add('切组预算核定：' + describeBudget(budget));
    notice.tell(describeBudget(budget));
  }

  const runNext = button('录下一组', measureNext, {class: 'quiet'});
  const series = button('连测三组', measureSeries, {class: 'primary'});
  const walkButton = button('试走六处焦点', walk, {class: 'quiet', dataset: {walkAction: ''}});
  const walkStatus = element('p', {
    class: 'walk-state',
    id: 'walk-state',
    role: 'status',
    'aria-live': 'polite',
    'aria-atomic': 'true',
    dataset: {walkState: ''}
  }, '尚未试走');
  const budgetInput = element('input', {
    type: 'number',
    min: 8,
    max: 10000,
    step: 'any',
    value: DEFAULT_BUDGET,
    'aria-label': '切组预算毫秒'
  });
  const budgetStatus = element('p', {class: 'budget-state', id: 'budget-state'}, '尚未核定');
  const node = element('div', {class: 'lab-content'},
    element('div', {class: 'lab-commands'},
      runNext,
      series,
      button('记录版面', recordLayout, {class: 'quiet'}),
      button('核对邻格', recordNeighbors, {class: 'quiet'}),
      walkButton
    ),
    element('div', {class: 'walk-status-bar'},
      element('span', {class: 'field-label'}, '试走进度'),
      walkStatus
    ),
    element('div', {class: 'budget-form'},
      field('预算 / ms', budgetInput),
      button('核定切组预算', checkBudget, {class: 'quiet'}),
      budgetStatus
    ),
    report.element
  );

  return {
    element: node,
    get budget() {
      return budget;
    },
    viewChanged,
    open() {
      const snapshot = resourceSnapshot();
      report.resources(snapshot, navigationDuration());
      session.resourceReceipt = captureResourceReceipt(snapshot, session.groupId);
      report.layout(snapshotLayout(sheet));
    },
    reset() {
      if (walkRun) {
        walkRun.discard = true;
        walkRun.stop('reset');
        walkRun = null;
        text(walkButton, '试走六处焦点');
      }
      lastSamples = [];
      budget = null;
      report.reset();
      text(walkStatus, '尚未试走');
      text(budgetStatus, '尚未核定');
    }
  };
}
