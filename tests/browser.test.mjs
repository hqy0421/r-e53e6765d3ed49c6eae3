import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {openProof, startChromium} from './chromium.mjs';

test('Chromium 审改、键盘切组、实测、下载与复开', async () => {
  const runtime = await startChromium();
  try {
    const {page} = await openProof(runtime.browser, runtime.url, {acceptDownloads: true});
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.getByRole('textbox', {name: 'S01 拟改值'}).fill('32.18');
    await page.getByRole('textbox', {name: 'S01 拟改值'}).press('Tab');
    await page.getByLabel('S01 拟改单元', {exact: true}).press('Alt+ArrowDown');
    await page.getByRole('heading', {name: '流速校样'}).waitFor();
    const browser = await page.context().newCDPSession(page);
    const nodes = (await browser.send('Accessibility.getFullAXTree')).nodes;
    assert.ok(nodes.some(node => node.name?.value === 'T01 拟改值' && !node.ignored));
    await page.getByRole('button', {name: '打开浏览器实验台'}).click();
    await page.getByRole('button', {name: '录下一组'}).click();
    const samples = page.locator('[data-lab-report="runs"] tbody tr');
    await samples.first().waitFor();
    assert.match(await samples.first().innerText(), /沉积/);
    assert.match(await samples.first().innerText(), /\d\.\d ms/);
    assert.match(await page.locator('[data-lab-report="layout"]').innerText(), /DOM 控件/);
    await page.getByRole('button', {name: '核定切组预算'}).click();
    await page.getByRole('button', {name: '盐度', exact: true}).click();

    // 试走逐站推进，状态栏给出当前站与到达进度
    await page.getByRole('button', {name: '试走六处焦点'}).click();
    await page.locator('[data-walk-state]').filter({hasText: '试走完成 6 / 6'}).waitFor();
    const walkSummary = await page.locator('[data-lab-report="walk"]').innerText();
    assert.match(walkSummary, /已到达/);
    assert.match(walkSummary, /最后停在 S06/);
    const walkRows = page.locator('[data-lab-report="walk"] tbody tr');
    assert.equal(await walkRows.count(), 6);
    assert.match(await walkRows.nth(0).innerText(), /S01/);
    assert.match(await walkRows.nth(5).innerText(), /S06/);
    assert.match(await page.locator('[data-lab-report="walk"]').innerText(), /S0[1-6] 拟改值/);

    // 手动把焦点移开后，试走不再把焦点夺回下一站
    await page.evaluate(() => {
      document.querySelector('[data-walk-action]').click();
      document.querySelector('input[aria-label="切组预算毫秒"]').focus();
    });
    await page.locator('[data-walk-state]').filter({hasText: /试走中断/}).waitFor();
    assert.match(await page.locator('[data-walk-state]').innerText(), /第 2 站 S02 未到（手动移开焦点）/);
    assert.equal(
      await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      '切组预算毫秒'
    );
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.entryId ?? null), null);

    // 视图在试走途中变化时，交代目标未到并在交接轨迹里标出中断站
    await page.evaluate(() => {
      document.querySelector('[data-walk-action]').click();
      document.querySelector('[data-group-id="sediment"]').click();
    });
    await page.locator('[data-walk-state]').filter({hasText: /视图在试走途中变化/}).waitFor();
    await page.getByRole('button', {name: '交接预览'}).click();
    const trailReview = page.locator('.handoff-trail');
    assert.match(await trailReview.innerText(), /视图在试走途中变化/);
    assert.match(await trailReview.innerText(), /逐站停靠复核/);
    assert.match(await trailReview.locator('[data-trail-summary]').innerText(), /未到/);
    await page.getByRole('button', {name: '关闭预览'}).click();
    await page.getByRole('button', {name: '盐度', exact: true}).click();
    await page.getByRole('button', {name: '交接预览'}).click();
    const downloading = page.waitForEvent('download');
    await page.getByRole('button', {name: '下载交接'}).click();
    const downloaded = await downloading;
    const bytes = await readFile(await downloaded.path());
    const pack = JSON.parse(bytes.toString('utf8'));
    assert.equal(pack.records.length, 36);
    assert.equal(pack.records[0].fields.find(field => field.name === 'value').proposed, '32.18');
    assert.equal(pack.focusTrail.status, 'interrupted');
    assert.equal(pack.focusTrail.reason, 'view-changed');
    assert.equal(pack.focusTrail.stations[0].entryId, 'S01');
    assert.equal(pack.focusTrail.stations.length, 6);
    const receiver = await openProof(runtime.browser, runtime.url);
    await receiver.page.getByLabel('交接文件').setInputFiles({
      name: downloaded.suggestedFilename(), mimeType: 'application/json', buffer: bytes
    });
    await receiver.page.getByText('已打开 盐度 交接校样', {exact: true}).waitFor();
    assert.equal(await receiver.page.getByRole('textbox', {name: 'S01 拟改值'}).inputValue(), '32.18');
    await receiver.page.getByRole('button', {name: '交接预览'}).click();
    const receiverTrail = receiver.page.locator('.handoff-trail');
    assert.match(await receiverTrail.innerText(), /视图在试走途中变化/);
    assert.match(await receiverTrail.innerText(), /盐度 \/ 全部状态 \/ 全部校核字段/);
    assert.match(await receiverTrail.innerText(), /字段 拟改值/);
    assert.equal(await receiverTrail.locator('tbody tr').count(), 6);
    assert.deepEqual(pageErrors, []);
    console.log('Chromium', runtime.browser.version(), 'AX 节点', nodes.length,
      '切组', (await samples.first().innerText()).replace(/\s+/g, ' '));
  } finally {
    await runtime.close();
  }
});
