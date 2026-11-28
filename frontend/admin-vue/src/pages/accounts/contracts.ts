export const roleLabels = { owner: '所有者', operator: '运营管理员', user: '普通用户' };
export const statusLabels = { active: '正常', suspended: '已停用' };

export interface Account {
  id: string;
  email: string | null;
  role: keyof typeof roleLabels;
  status: keyof typeof statusLabels;
  createdAt: string;
  lastLoginAt: string | null;
  revision: number;
}
export const accountPath = '/v1/admin/accounts';
