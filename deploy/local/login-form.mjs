import assert from 'node:assert/strict';

const segments = ['0,1 8,1', '9,2 9,8', '9,10 9,16', '0,17 8,17', '-1,10 -1,16', '-1,2 -1,8', '0,9 8,9'];
const digits = ['012345', '12', '01643', '01236', '5612', '05623', '056234', '012', '0123456', '012356'];

export function captchaAnswer(html) {
  const groups = [...html.matchAll(/<g transform="translate\([^"]+\)">(.+?)<\/g>/g)];
  const answer = groups.map(([, shapes]) => {
    const glyph = [...shapes.matchAll(/points="([^"]+)"/g)].map(([, points]) => segments.indexOf(points)).join('');
    return digits.indexOf(glyph);
  }).join('');
  assert.match(answer, /^\d{4}$/);
  return answer;
}

export const localPassword = process.env.LOCAL_LOGIN_PASSWORD ?? 'LocalAgent-2026!';

export async function submitLogin(page, account, { password = localPassword, captcha } = {}) {
  await page.getByLabel('用户名').fill(account + '@example.test');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByLabel('数字验证码', { exact: true }).fill(captcha ?? captchaAnswer(await page.content()));
  await page.getByRole('button', { name: '登录', exact: true }).click();
}
