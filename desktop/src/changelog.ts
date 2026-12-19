export interface AppChangelogItem {
  type: 'added' | 'improved' | 'fixed';
  text: string;
}

export interface AppChangelogRelease {
  versionName: string;
  versionCode: number;
  date: string;
  title: string;
  summary: string;
  changes: AppChangelogItem[];
}

export interface AppChangelog {
  releases: AppChangelogRelease[];
}

const VALID_ITEM_TYPES = new Set<string>(['added', 'improved', 'fixed']);
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function parseChangelog(rawJson: string): AppChangelog {
  const parsed = JSON.parse(rawJson) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('更新日志格式无效。');
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.releases)) {
    throw new Error('更新日志缺少 releases 数组。');
  }
  const releases: AppChangelogRelease[] = obj.releases.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('更新日志条目格式无效。');
    }
    const r = item as Record<string, unknown>;
    const changesRaw = Array.isArray(r.changes) ? r.changes : [];
    const changes: AppChangelogItem[] = changesRaw.map((c) => {
      const entry = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
      return {
        type: String(entry.type ?? '') as AppChangelogItem['type'],
        text: typeof entry.text === 'string' ? entry.text : '',
      };
    });
    return {
      versionName: typeof r.versionName === 'string' ? r.versionName : '',
      versionCode: typeof r.versionCode === 'number' ? r.versionCode : 0,
      date: typeof r.date === 'string' ? r.date : '',
      title: typeof r.title === 'string' ? r.title : '',
      summary: typeof r.summary === 'string' ? r.summary : '',
      changes,
    };
  });
  return { releases };
}

export function validateChangelog(changelog: AppChangelog): string[] {
  const errors: string[] = [];
  if (changelog.releases.length === 0) {
    errors.push('更新日志至少需要包含 1 条版本记录。');
    return errors;
  }
  const seenNames = new Set<string>();
  let previousCode = Number.MAX_SAFE_INTEGER;
  changelog.releases.forEach((release, index) => {
    const label = `releases[${index}](${release.versionName})`;
    const name = release.versionName.trim();
    if (!name) {
      errors.push(`${label}: versionName 不能为空。`);
    } else if (seenNames.has(name)) {
      errors.push(`${label}: versionName 重复。`);
    } else {
      seenNames.add(name);
    }
    if (!Number.isInteger(release.versionCode) || release.versionCode <= 0) {
      errors.push(`${label}: versionCode 必须为正整数。`);
    } else if (release.versionCode >= previousCode) {
      errors.push(`${label}: versionCode 必须按降序排列且不可重复。`);
    } else {
      previousCode = release.versionCode;
    }
    if (!ISO_DATE_PATTERN.test(release.date.trim())) {
      errors.push(`${label}: date 必须为 YYYY-MM-DD 格式。`);
    }
    if (release.changes.length === 0) {
      errors.push(`${label}: changes 至少包含 1 条更新说明。`);
    }
    release.changes.forEach((item, itemIndex) => {
      if (!VALID_ITEM_TYPES.has(item.type)) {
        errors.push(`${label}.changes[${itemIndex}]: 不支持的 type=${item.type}（允许值: added, improved, fixed）。`);
      }
      if (!item.text.trim()) {
        errors.push(`${label}.changes[${itemIndex}]: text 不能为空。`);
      }
    });
  });
  return errors;
}

export function hasRelease(changelog: AppChangelog, versionName: string, versionCode: number): boolean {
  const targetName = versionName.trim();
  return changelog.releases.some(
    (r) => r.versionName.trim() === targetName && r.versionCode === versionCode,
  );
}

export function resolveInstalledReleaseCode(
  releases: AppChangelogRelease[],
  currentVersionName: string,
  currentVersionCode: number,
): number | null {
  const byCode = releases.find((r) => r.versionCode === currentVersionCode);
  if (byCode) return byCode.versionCode;
  const normalized = currentVersionName.trim().replace(/-dev$/, '');
  return releases.find((r) => r.versionName.trim() === normalized)?.versionCode ?? null;
}
