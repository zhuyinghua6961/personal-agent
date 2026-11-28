export const labels = { draft: '草稿', scheduled: '待生效', live: '生效中', expired: '已到期', withdrawn: '已撤回' };
export const tones = { draft: 'gray', scheduled: 'amber', live: 'green', expired: 'gray', withdrawn: 'gray' };
export type DisplayStatus = keyof typeof labels;
export interface Announcement {
  id: string;
  title: string;
  body: string;
  revision: number;
  status: 'draft' | 'published' | 'withdrawn';
  displayStatus: DisplayStatus;
  startsAt: string | null;
  endsAt: string | null;
}
export const collection = '/v1/admin/announcements';
