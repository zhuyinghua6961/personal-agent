import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const changelogPath = resolve(root, 'assets/changelog.json');
const changelog = JSON.parse(readFileSync(changelogPath, 'utf8'));

const validTypes = new Set(['added', 'improved', 'fixed']);
const isoDate = /^\d{4}-\d{2}-\d{2}$/;

const errors = [];
if (!Array.isArray(changelog?.releases) || changelog.releases.length === 0) {
  errors.push('assets/changelog.json 必须包含非空 releases 数组。');
} else {
  const seen = new Set();
  let prevCode = Number.MAX_SAFE_INTEGER;
  changelog.releases.forEach((r, i) => {
    const label = `releases[${i}](${r?.versionName ?? ''})`;
    const name = typeof r?.versionName === 'string' ? r.versionName.trim() : '';
    if (!name) errors.push(`${label}: versionName 不能为空。`);
    else if (seen.has(name)) errors.push(`${label}: versionName 重复。`);
    else seen.add(name);

    if (!Number.isInteger(r?.versionCode) || r.versionCode <= 0) {
      errors.push(`${label}: versionCode 必须为正整数。`);
    } else if (r.versionCode >= prevCode) {
      errors.push(`${label}: versionCode 必须按降序排列且不可重复。`);
    } else {
      prevCode = r.versionCode;
    }

    if (typeof r?.date !== 'string' || !isoDate.test(r.date.trim())) {
      errors.push(`${label}: date 必须为 YYYY-MM-DD 格式。`);
    }

    if (!Array.isArray(r?.changes) || r.changes.length === 0) {
      errors.push(`${label}: changes 至少需要 1 条更新说明。`);
    } else {
      r.changes.forEach((item, j) => {
        if (!validTypes.has(item?.type)) {
          errors.push(`${label}.changes[${j}]: 不支持的 type=${item?.type}`);
        }
        if (typeof item?.text !== 'string' || !item.text.trim()) {
          errors.push(`${label}.changes[${j}]: text 不能为空。`);
        }
      });
    }
  });
}

const versionName = String(pkg.version ?? '').trim();
const versionCode = Number(pkg.versionCode);
if (!Number.isInteger(versionCode) || versionCode <= 0) {
  errors.push('desktop/package.json 必须设置正整数 versionCode。');
} else if (!versionName.endsWith('-dev')) {
  const matched = Array.isArray(changelog?.releases) && changelog.releases.some(
    (r) => typeof r?.versionName === 'string' && r.versionName.trim() === versionName && r.versionCode === versionCode,
  );
  if (!matched) {
    errors.push(`发版前请先在 desktop/assets/changelog.json 中写入版本 ${versionName} (versionCode=${versionCode}) 的更新日志。`);
  }
}

if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log(`更新日志校验通过：${versionName} (versionCode=${versionCode})，共 ${changelog.releases.length} 条记录。`);
