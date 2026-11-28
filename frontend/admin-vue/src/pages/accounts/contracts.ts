export const roleLabels = { owner: '所有者', operator: '运营管理员', user: '普通用户' };
export const statusLabels = { active: '正常', suspended: '已停用' };
export const invitationLabels = { pending: '待发送', sent: '已发送', accepted: '已接受', expired: '已过期', failed: '发送失败' };

export interface Account {
  id: string;
  email: string | null;
  role: keyof typeof roleLabels;
  status: keyof typeof statusLabels;
  createdAt: string;
  lastLoginAt: string | null;
  revision: number;
}
export interface Invitation {
  id: string;
  status: keyof typeof invitationLabels;
}
export const accountPath = '/v1/admin/accounts';
export const invitationPath = '/v1/admin/account-invitations';
