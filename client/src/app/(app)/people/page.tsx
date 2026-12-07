'use client'

import { useEffect, useState } from 'react'
import { useSession, type Account } from '@/components/session-provider'
import { peopleLocations } from '@/lib/auth'
import { peopleApi, type Invitation, type StoreMember } from '@/lib/api/people'

const actionStyle = 'rounded-lg px-3 py-2 text-sm font-semibold text-teal-800 hover:bg-teal-50 disabled:opacity-50'
const panel = 'rounded-xl border border-stone-200 bg-white p-5 space-y-4'

function StorePeople({ store, account }: { store: Account['locations'][number]; account: Account }) {
  const [email, setEmail] = useState('')
  const [data, setData] = useState<{ invitations: Invitation[]; members: StoreMember[] } | null>(null)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [listError, setListError] = useState('')
  const [notice, setNotice] = useState('')
  useEffect(() => {
    let current = true
    Promise.all([peopleApi.invitations(store.id), peopleApi.members(store.id)])
      .then(([invitations, members]) => {
        if (current) { setData({ ...invitations, ...members }); setListError('') }
      }).catch(err => {
        if (current) { setData(null); setListError(err.message) }
      })
    return () => { current = false }
  }, [store.id, revision])

  async function act(operation: () => Promise<unknown>, success: string) {
    if (busy) return
    setBusy(true)
    setNotice('')
    setError('')
    try {
      await operation()
      setNotice(success)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed. Please try again.')
    } finally {
      // Delivery may fail after the invitation was committed.
      setRevision(n => n + 1)
      setBusy(false)
    }
  }

  const managesBrand = account.permissions.some(p => p.permission === 'role_assignments.manage' &&
    (p.scope === 'organization' || (p.scope === 'brand' && p.brandId === store.brandId)))

  return <>
    <form className={panel} onSubmit={e => {
      e.preventDefault()
      void act(async () => { await peopleApi.invite(store.id, email.trim()); setEmail('') }, 'Invitation email sent.')
    }}>
      <h2 className="font-semibold">Invite an employee</h2>
      <label className="block text-sm">Email address
        <input type="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)}
          className="mt-1 block w-full max-w-md rounded-lg border border-stone-300 px-3 py-2" />
      </label>
      <button disabled={busy} className="rounded-lg bg-teal-700 px-4 py-2 text-sm text-white disabled:opacity-50">Send invitation</button>
    </form>
    {notice && <p role="status" className="text-sm text-teal-800">{notice}</p>}
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    {listError && <div role="alert" className="text-sm text-red-700">{listError} <button className={actionStyle} onClick={() => setRevision(n => n + 1)}>Retry</button></div>}
    {!data && !listError && <p role="status">Loading people…</p>}
    {data && <>
      <section className={panel}>
        <h2 className="font-semibold">Pending invitations</h2>
        {!data.invitations.length && <p className="text-sm text-stone-500">No pending invitations.</p>}
        {data.invitations.map(invite => <div key={invite.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-3">
          <div className="break-all text-sm">{invite.email}<p className="text-xs text-stone-500">Expires {new Date(invite.expiresAt).toLocaleDateString()}</p></div>
          <div><button disabled={busy} className={actionStyle} onClick={() => void act(() => peopleApi.invite(store.id, invite.email), 'Invitation resent.')}>Resend</button>
            <button disabled={busy} className={actionStyle} onClick={() => {
              if (window.confirm(`Cancel the invitation for ${invite.email} to ${store.name}?`))
                void act(() => peopleApi.cancel(store.id, invite.id), 'Invitation cancelled.')
            }}>Cancel invitation</button></div>
        </div>)}
      </section>
      <section className={panel}>
        <h2 className="font-semibold">Store members</h2>
        {!data.members.length && <p className="text-sm text-stone-500">No store assignments.</p>}
        {data.members.map(member => <div key={member.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-stone-100 pt-3">
          <div className="text-sm"><strong>{member.fullName}</strong><p className="text-stone-500">{member.email} · {member.role === 'employee' ? 'Employee' : 'Location manager'}</p></div>
          {member.id !== account.userId && (managesBrand || member.role === 'employee') &&
            <button disabled={busy} className="text-sm font-semibold text-red-700 disabled:opacity-50" onClick={() => {
              if (window.confirm(`Remove ${member.fullName}’s store assignment at ${store.name}? Their other assignments are preserved.`))
                void act(() => peopleApi.remove(store.id, member.id), 'Store assignment removed.')
            }}>Remove store access</button>}
        </div>)}
      </section>
    </>}
  </>
}

export default function PeoplePage() {
  const { session } = useSession()
  const [selected, setSelected] = useState('')
  if (session?.mode !== 'supabase') return null
  const stores = peopleLocations(session.account, session.brand)
  const store = stores.find(l => l.id === selected) ?? stores[0]
  if (!store) return null
  return <div className="mx-auto max-w-3xl space-y-5 p-4 md:p-6">
    <h1 className="text-xl font-semibold">People</h1>
    <div className="text-sm">
      <label htmlFor="people-store">Store</label>
      <select id="people-store" value={store.id} onChange={e => setSelected(e.target.value)} className="ml-3 rounded-lg border border-stone-300 bg-white px-3 py-2">
        {stores.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
      </select>
    </div>
    <StorePeople key={store.id} store={store} account={session.account} />
  </div>
}
