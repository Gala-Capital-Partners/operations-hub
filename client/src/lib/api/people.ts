import { API_BASE_URL, ApiError } from '@/lib/api/tasks'
import { getAccessToken } from '@/lib/supabase'

export type Invitation = { id: string; email: string; expiresAt: string }
export type StoreMember = { id: string; fullName: string; email: string; role: 'employee' | 'location_manager' }

async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const token = await getAccessToken()
  if (!token) throw new Error('Please sign in again.')
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method, cache: 'no-store',
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 204) return undefined as T
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(data?.error?.message ?? 'Request failed. Please try again.', res.status)
  return data as T
}

export const peopleApi = {
  invitations: (store: string) => request<{ invitations: Invitation[] }>(`/locations/${store}/invitations`),
  members: (store: string) => request<{ members: StoreMember[] }>(`/locations/${store}/members`),
  invite: (store: string, email: string) => request(`/locations/${store}/invitations`, 'POST', { email }),
  cancel: (store: string, id: string) => request(`/locations/${store}/invitations/${id}`, 'DELETE'),
  remove: (store: string, id: string) => request(`/locations/${store}/members/${id}`, 'DELETE'),
  accept: (token: string, fullName: string) => request<{ locationId: string }>('/invitations/accept', 'POST', { token, fullName }),
}
