'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useSession } from '@/components/session-provider'
import { peopleApi } from '@/lib/api/people'
import { getSupabase } from '@/lib/supabase'

const CALLBACK_KEY = 'opshub.invitation-callback'

function clearCallback() {
  try { sessionStorage.removeItem(CALLBACK_KEY) } catch { /* Storage is optional. */ }
}

async function openInvitation() {
  const auth = getSupabase()?.auth
  if (!auth) throw new Error('Invitation sign-in is unavailable.')
  const url = new URL(window.location.href)
  const token = url.searchParams.get('invitation')
  const fragment = new URLSearchParams(url.hash.slice(1))
  // Supabase sends an implicit-flow session in the fragment. Remove credentials
  // from browser history before doing any asynchronous work.
  window.history.replaceState(window.history.state, '', url.pathname + url.search)
  if (fragment.has('error') || url.searchParams.has('error')) {
    throw new Error('This email link has expired or is invalid. Ask your manager to resend it.')
  }
  if (!token || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(token)) {
    throw new Error('Open the invitation link from your email.')
  }
  const access = fragment.get('access_token')
  const refresh = fragment.get('refresh_token')
  if (!!access !== !!refresh) throw new Error('This link is incomplete. Ask your manager to resend it.')
  const { data, error } = access && refresh
    ? await auth.setSession({ access_token: access, refresh_token: refresh })
    : await auth.getSession()
  if (error || !data.session?.user.email) throw new Error('Open a fresh invitation link from your email.')
  // A reload may reuse the session established by this email link in this tab.
  const binding = token + '/' + data.session.user.id
  if (access && refresh) {
    try { sessionStorage.setItem(CALLBACK_KEY, binding) } catch { /* Reload requires a fresh link. */ }
  } else if (sessionStorage.getItem(CALLBACK_KEY) !== binding) {
    throw new Error('Reopen the link sent to the invited email address.')
  }
  return { token, email: data.session.user.email, userId: data.session.user.id }
}

export default function AcceptInvitationPage() {
  const router = useRouter()
  const { loadAccount } = useSession()
  const opening = useRef<ReturnType<typeof openInvitation> | null>(null)
  const [invite, setInvite] = useState<Awaited<ReturnType<typeof openInvitation>> | null>(null)
  const [name, setName] = useState('')
  const [existingPassword, setExistingPassword] = useState(false)
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let current = true
    opening.current ??= openInvitation()
    opening.current.then(value => { if (current) setInvite(value) })
      .catch(err => { if (current) setError(err.message) })
    return () => { current = false }
  }, [])

  async function accept(event: FormEvent) {
    event.preventDefault()
    const auth = getSupabase()?.auth
    if (!invite || !auth || busy) return
    setBusy(true)
    setError('')
    try {
      const { data } = await auth.getSession()
      if (data.session?.user.id !== invite.userId) throw new Error('Your account changed. Reopen the invitation email.')
      if (existingPassword) {
        const result = await auth.signInWithPassword({ email: invite.email, password })
        if (result.error || result.data.user?.id !== invite.userId) {
          throw new Error('Could not verify your current password. Check it and try again.')
        }
      } else {
        const result = await auth.updateUser({ password })
        if (result.error) throw new Error('Could not save this password. Try a different password or use your existing one.')
        setExistingPassword(true)
      }
      await peopleApi.accept(invite.token, name.trim())
      const current = (await auth.getSession()).data.session
      if (current?.user.id !== invite.userId) throw new Error('Reopen the invitation email to continue.')
      await loadAccount(current.access_token)
      clearCallback()
      window.history.replaceState(window.history.state, '', window.location.pathname)
      router.replace('/tasks')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not accept the invitation. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  async function signOut() {
    setBusy(true)
    try {
      const result = await getSupabase()?.auth.signOut({ scope: 'local' })
      if (result?.error) throw result.error
      clearCallback()
      window.history.replaceState(window.history.state, '', window.location.pathname)
      setInvite(null)
      setPassword('')
      setError('Open the invitation email for the account you want to use.')
    } catch {
      setError('Could not sign out. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="min-h-screen bg-stone-50 flex items-center justify-center p-5">
      <section className="w-full max-w-md rounded-2xl bg-white border border-stone-200 p-7 space-y-5">
        <h1 className="text-2xl font-semibold">Accept store invitation</h1>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        {invite ? <form onSubmit={accept} className="space-y-4">
          <p className="text-sm text-stone-600">Join your store as {invite.email}.</p>
          <label className="block text-sm">Full name
            <input required maxLength={200} autoComplete="name" value={name} onChange={e => setName(e.target.value)}
              className="block w-full mt-1 rounded-lg border border-stone-300 px-3 py-2" />
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={existingPassword} disabled={busy} onChange={e => {
              setExistingPassword(e.target.checked)
              setPassword('')
            }} />
            Use my existing password
          </label>
          <label className="block text-sm">{existingPassword ? 'Current password' : 'Set a password'}
            <input type="password" required autoComplete={existingPassword ? 'current-password' : 'new-password'} value={password} onChange={e => setPassword(e.target.value)}
              aria-describedby={existingPassword ? undefined : 'new-password-hint'}
              className="block w-full mt-1 rounded-lg border border-stone-300 px-3 py-2" />
          </label>
          {!existingPassword && <p id="new-password-hint" className="text-sm text-stone-600">
            Already have an OpsHub account? Setting a new password replaces your current one. Select “Use my existing password” to keep it.
          </p>}
          <button disabled={busy || !name.trim()} className="rounded-lg bg-teal-700 text-white px-4 py-2 disabled:opacity-50">
            {busy ? 'Joining…' : 'Accept invitation'}
          </button>
        </form> : !error && <p role="status">Opening invitation…</p>}
        {(invite || error) && <button type="button" disabled={busy} onClick={signOut}
          className="block text-sm text-teal-700 underline">Not you? Sign out</button>}
        <Link href="/" className="block text-sm text-teal-700 underline">Back to sign in</Link>
      </section>
    </main>
  )
}
