import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { api, clearLoginLimits, login } from './app-login-fixture.mjs';
import { localConfig, root } from './local-config.mjs';

const target = localConfig('auth-test');
const { user } = target.origins;
const mode = process.env.TABLE_TRANSFORM_TEST_MODE ?? 'standard';
const big = mode === 'large' || mode === 'late';
const totalRows = big ? 20_000 : 2;
const totalAmount = big ? 30_000 : 31;
const python = join(root, 'table-worker/.venv/bin/python');
const browser = await chromium.launch({ executablePath: process.env.LOCAL_BROWSER_EXECUTABLE || undefined });
const dir = await mkdtemp(join(tmpdir(), 'verify-table-transform-'));

try {
  clearLoginLimits(target);
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await login(page, target, 'user');

  const template = join(dir, 'template.xlsx');
  execFileSync(python, ['-c', `
import openpyxl, sys
workbook = openpyxl.Workbook()
sheet = workbook.active
sheet.title = "Orders"
sheet.append(["ID", "Amount", "Double"])
sheet.append(["", 0, "=B2*2"])
sheet.append(["Total", "=SUM(B2:B2)"])
sheet["E1"] = "=B3"
sheet["B2"].number_format = "0.00"
sheet.merge_cells("A5:D5")
workbook.save(sys.argv[1])
`, template]);
  async function upload(name, buffer, mimeType) {
    const response = await context.request.post(user + '/v1/attachments/drafts', {
      headers: { Origin: user, 'Idempotency-Key': randomUUID() },
      multipart: { file: { name, buffer, mimeType } },
    });
    assert.equal(response.status(), 201, await response.text());
    return (await response.json()).id;
  }
  const sourceIds = [];
  if (big) {
    let index = 0;
    for (const count of [7000, 7000, 6000]) {
      const rows = Array.from({ length: count }, () => String(++index).padStart(6, '0') + ',1.50');
      rows.push('Total,' + count * 1.5);
      sourceIds.push(await upload('orders-' + index + '.csv', Buffer.from(['ID,Amount', ...rows].join('\n') + '\n'), 'text/csv'));
    }
  } else if (mode !== 'turnTimeout') {
    sourceIds.push(await upload('orders.csv', Buffer.from('ID,Amount\n001,10.50\n002,20.50\nTotal,31.00\n'), 'text/csv'));
  }
  if (mode !== 'turnTimeout') sourceIds.push(await upload('template.xlsx', await readFile(template), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'));
  const request = await (await api(context, user, '/v1/conversations', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: {
      content: (mode === 'turnTimeout' ? 'turn-timeout-fixture' : 'table-transform-fixture ' + mode) + ' ' + randomUUID(),
      modelId: 'mock-a/chat',
      ...(mode === 'turnTimeout' ? {} : { skillId: 'table-transform', attachmentIds: sourceIds }),
    },
  })).json();
  const base = '/v1/conversations/' + request.id;
  async function assistant(messageId, status = 'completed') {
    const deadline = Date.now() + (mode === 'late' ? 150_000 : 45_000);
    do {
      const { messages } = await (await api(context, user, base)).json();
      const message = messages.find(({ id }) => id === messageId);
      if (message?.status === status) return message;
      if (['completed', 'failed'].includes(message?.status)) assert.fail(JSON.stringify(message));
      await new Promise((done) => setTimeout(done, 250));
    } while (Date.now() < deadline);
    assert.fail('table transform turn timed out');
  }
  if (['timeout', 'upstream502', 'turnTimeout'].includes(mode)) {
    const expected = { timeout: 'UPSTREAM_TIMEOUT', upstream502: 'UPSTREAM_ERROR', turnTimeout: 'TURN_TIMEOUT' }[mode];
    const failedStage = mode === 'turnTimeout'
      ? (step) => step.kind === 'model'
      : (step) => step.activity?.skillStage === '生成字段映射方案';
    const failed = await assistant(request.assistantMessageId, 'failed');
    assert.equal(failed.error.code, expected);
    assert.ok(failed.steps.some((step) => failedStage(step)
      && step.status === 'failed' && step.errorCode === expected), JSON.stringify(failed.steps));
    assert.equal(failed.artifacts?.length ?? 0, 0);
    console.log(JSON.stringify({ mode, code: expected, steps: failed.steps.map(({ activity, kind, status, errorCode, durationMs }) =>
      ({ stage: activity?.skillStage ?? kind, status, errorCode, durationMs })) }));
  } else {
    const planned = await assistant(request.assistantMessageId);
    const draft = planned.skill.transformDraft;
    assert.equal(draft.status, 'pending');
    assert.equal(draft.preview.totalOutputRows, totalRows);
    assert.equal(draft.templateName, 'template.xlsx');
    assert.deepEqual(draft.sources.map(({ fileName }) => fileName).sort(),
      big ? ['orders-14000.csv', 'orders-20000.csv', 'orders-7000.csv'] : ['orders.csv']);
    const sourceTable = big ? 'combined' : 'orders1';
    assert.deepEqual(draft.mappings.map(({ targetSheet, targetCol, source }) => [targetSheet, targetCol, source]),
      [['Orders', 'A', `${sourceTable}.ID`], ['Orders', 'B', `${sourceTable}.Amount`]]);
    assert.deepEqual(draft.formulaColumns, ['Orders!C']);
    const amountCheck = draft.preflightChecks.find(({ kind, name }) => kind === 'sum' && name === `${sourceTable}.Amount -> Orders!B`);
    assert.ok(amountCheck, 'missing Amount reconciliation');
    assert.equal(amountCheck.status, 'PASS');
    assert.equal(Number(amountCheck.sourceSum), totalAmount);
    assert.equal(Number(amountCheck.targetSum), totalAmount);
    assert.equal(Number(amountCheck.delta), 0);
    assert.equal(planned.artifacts?.length ?? 0, 0);
    if (mode === 'repair') {
      assert.ok(planned.steps.some((step) => step.stepKey === 'skill:table-repair:1' && step.status === 'completed'));
    }

    const query = page.getByRole('navigation', { name: '云端对话' });
    const { conversation } = await (await api(context, user, base)).json();
    await query.getByRole('button', { name: conversation.title, exact: true }).click();
    const submitted = page.waitForResponse((response) =>
      new URL(response.url()).pathname === base + '/turns' && response.request().method() === 'POST');
    await page.getByRole('button', { name: '确认生成成品表', exact: true }).click();
    const response = await submitted;
    assert.equal(response.status(), 202, await response.text());
    assert.deepEqual(response.request().postDataJSON().transformConfirm, { draftId: draft.draftId });
    const confirmation = await response.json();
    const completed = await assistant(confirmation.assistantMessageId);
    assert.equal(completed.skill.activation, 'confirm');
    assert.equal(completed.artifacts.length, 1);
    assert.equal((await assistant(request.assistantMessageId)).skill.transformDraft.status, 'executed');
    await page.locator('#message-' + request.assistantMessageId).getByText('已确认并生成', { exact: true }).first().waitFor();

    const workbook = join(dir, 'delivered.xlsx');
    const downloadStart = performance.now();
    const file = await api(context, user, base + '/files/' + completed.artifacts[0].id);
    await writeFile(workbook, await file.body());
    const downloadMs = Math.round(performance.now() - downloadStart);
    execFileSync(python, ['-c', `
import openpyxl, sys
rows, amount = int(sys.argv[2]), float(sys.argv[3])
values = openpyxl.load_workbook(sys.argv[1], data_only=True).active
formulas = openpyxl.load_workbook(sys.argv[1]).active
if rows > 2:
    actual = {values.cell(row, 1).value for row in range(2, rows + 2)}
    assert actual == {str(index).zfill(6) for index in range(1, rows + 1)}
    assert values[f"C{rows+1}"].value == 3
else:
    assert values["A2"].value == "001"
assert values["B2"].value == (1.50 if rows > 2 else 10.50)
assert values[f"B{rows+2}"].value == amount
assert values["E1"].value == amount
assert formulas["C3"].value == "=B3*2"
assert formulas["B3"].number_format == "0.00"
assert f"A{rows+4}:D{rows+4}" in formulas.merged_cells
`, workbook, String(totalRows), String(totalAmount)]);
    const stages = [...planned.steps, ...completed.steps].filter((step) => step.activity?.skillStage)
      .map(({ activity, durationMs }) => ({ stage: activity.skillStage, durationMs }));
    if (mode === 'late') assert.ok(stages.some(({ stage, durationMs }) => stage === '生成字段映射方案' && durationMs > 90_000));
    console.log(JSON.stringify({ mode, model: 'mock-a/chat', rows: totalRows, amount: totalAmount, stages, downloadMs }));
    console.log('Verified draft, explicit confirmation, XLSX download, formulas, styles and merges');
  }
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
