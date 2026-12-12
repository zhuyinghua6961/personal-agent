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
  const sourceId = await upload('orders.csv', Buffer.from('ID,Amount\n001,10.50\n002,20.50\nTotal,31.00\n'), 'text/csv');
  const templateId = await upload('template.xlsx', await readFile(template), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const request = await (await api(context, user, '/v1/conversations', {
    method: 'POST', status: 202, headers: { 'Idempotency-Key': randomUUID() },
    data: {
      content: 'table-transform-fixture ' + randomUUID(), modelId: 'mock-a/chat',
      skillId: 'table-transform', attachmentIds: [sourceId, templateId],
    },
  })).json();
  const base = '/v1/conversations/' + request.id;
  async function assistant(messageId) {
    const deadline = Date.now() + 45_000;
    do {
      const { messages } = await (await api(context, user, base)).json();
      const message = messages.find(({ id }) => id === messageId);
      if (message?.status === 'completed') return message;
      if (message?.status === 'failed') assert.fail(JSON.stringify(message));
      await new Promise((done) => setTimeout(done, 250));
    } while (Date.now() < deadline);
    assert.fail('table transform turn timed out');
  }
  const planned = await assistant(request.assistantMessageId);
  const draft = planned.skill.transformDraft;
  assert.equal(draft.status, 'pending');
  assert.equal(draft.preview.totalOutputRows, 2);
  assert.equal(planned.artifacts?.length ?? 0, 0);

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
  const file = await api(context, user, base + '/files/' + completed.artifacts[0].id);
  await writeFile(workbook, await file.body());
  execFileSync(python, ['-c', `
import openpyxl, sys
values = openpyxl.load_workbook(sys.argv[1], data_only=True).active
formulas = openpyxl.load_workbook(sys.argv[1]).active
assert values["A2"].value == "001"
assert values["B2"].value == 10.50
assert values["B4"].value == 31
assert values["E1"].value == 31
assert formulas["C3"].value == "=B3*2"
assert formulas["B3"].number_format == "0.00"
assert "A6:D6" in formulas.merged_cells
`, workbook]);
  console.log('Verified draft, explicit confirmation, XLSX download, formulas, styles and merges');
} finally {
  await browser.close();
  await rm(dir, { recursive: true, force: true });
}
