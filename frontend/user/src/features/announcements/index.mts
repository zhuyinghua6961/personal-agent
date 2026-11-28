export type Announcement = {
  id: string
  title: string
  body: string
  startsAt: string
  endsAt: string | null
  readAt: string | null
}

export type AnnouncementPage = { items: Announcement[]; nextCursor: string | null }

type UserApi = <T>(path: string, options?: RequestInit) => Promise<T>

export function createAnnouncementsClient(api: UserApi) {
  return {
    list({ cursor, limit, signal }: { cursor?: string; limit?: number; signal?: AbortSignal } = {}) {
      const query = new URLSearchParams()
      if (cursor !== undefined) query.set('cursor', cursor)
      if (limit !== undefined) query.set('limit', String(limit))
      const suffix = query.size ? `?${query}` : ''
      return api<AnnouncementPage>(`/v1/announcements${suffix}`, { signal, cache: 'no-store' })
    },

    markRead(id: string, signal?: AbortSignal) {
      return api<{ readAt: string }>(`/v1/announcements/${encodeURIComponent(id)}/read`, {
        method: 'PUT', signal, cache: 'no-store',
      })
    },
  }
}
