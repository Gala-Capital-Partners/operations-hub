'use client'

import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { editableDefinitions, type DefinitionInput, type EditableDefinition } from '@/lib/api/editable-definitions'
import { TaskApiError } from '@/lib/api/task-instances'

const recurrenceOptions = [
  ['', 'Once'], ['FREQ=DAILY', 'Daily'], ['FREQ=WEEKLY', 'Weekly'],
  ['FREQ=MONTHLY', 'Monthly'], ['FREQ=YEARLY', 'Yearly'], ['custom', 'Custom rule'],
]
const weekdays = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function weekday(date: string) {
  return weekdays[new Date(date + 'T00:00:00Z').getUTCDay()]
}

const inputStyle = 'block w-full rounded-md border border-stone-300 bg-white px-3 py-2 mt-1'

// Native time inputs accept milliseconds, while PostgreSQL also stores microseconds.
function timeInputProps(savedTimes: string[]) {
  if (savedTimes.some(time => /\.\d{4,}$/.test(time))) {
    return {
      type: 'text',
      pattern: '([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,6})?)?',
      title: 'Enter a 24-hour time, optionally including seconds and up to six fractional digits.',
    }
  }
  return { type: 'time', step: 'any' }
}

function EditForm({ definition, onSave, onCancel }: {
  definition: EditableDefinition
  onSave: (input: DefinitionInput) => Promise<void>
  onCancel: () => void
}) {
  const d = definition
  const rule = d.recurrenceRule ?? ''
  // More complex weekly rules (for example COUNT or INTERVAL) stay in the custom editor.
  const weeklyDays = /^FREQ=WEEKLY;BYDAY=([A-Z,]+)$/.exec(rule)
  const preset = weeklyDays ? 'FREQ=WEEKLY' : rule
  const [repeat, setRepeat] = useState(recurrenceOptions.some(([value]) => value === preset) ? preset : 'custom')
  const [startDate, setStartDate] = useState(d.startDate)
  const [days, setDays] = useState(weeklyDays ? weeklyDays[1].split(',') : [weekday(d.startDate)])
  const [times, setTimes] = useState(d.scheduledTimes.length ? d.scheduledTimes : [''])
  const [dueTime, setDueTime] = useState(d.dueTime ?? '')
  const [mode, setMode] = useState(d.scheduleMode)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [outdated, setOutdated] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || outdated) return
    const data = new FormData(event.currentTarget)
    const value = (key: string) => String(data.get(key) ?? '').trim()
    const number = (key: string) => value(key) ? Number(value(key)) : null
    let recurrenceRule = repeat === 'custom' ? value('rule') : repeat || null
    if (repeat === 'FREQ=WEEKLY') {
      if (!days.includes(weekday(startDate))) {
        setError('Choose at least one weekday and include the start date’s weekday.')
        return
      }
      // Keep the original implicit weekday when a simple weekly rule is unchanged.
      if (weeklyDays || days.length > 1) recurrenceRule = 'FREQ=WEEKLY;BYDAY=' + days.join(',')
    }
    if (mode === 'timed' && new Set(times).size !== times.length) {
      setError('Each scheduled time must be different.')
      return
    }
    setBusy(true)
    setError('')
    try {
      await onSave({
        brandId: d.brandId, locationId: d.locationId, revision: d.revision,
        name: value('name'), description: value('description'), category: value('category') as DefinitionInput['category'],
        recurrenceRule,
        startDate, endDate: repeat ? value('end') || null : null,
        scheduleMode: mode, dueTime: mode === 'all_day' ? dueTime || null : null,
        scheduledTimes: mode === 'timed' ? times : [],
        numericUnit: value('unit') || null, numericMin: number('min'), numericMax: number('max'),
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save changes.')
      setOutdated(err instanceof TaskApiError && err.status === 409)
    } finally {
      setBusy(false)
    }
  }

  return <form onSubmit={submit} className="space-y-4">
    <p className="text-sm text-stone-600">Changes apply after today in each store’s timezone. Completed tasks keep their original details.</p>
    <fieldset disabled={busy || outdated} className="grid gap-3 text-sm sm:grid-cols-2">
      <label>Name<input className={inputStyle} name="name" defaultValue={d.name} required maxLength={200} /></label>
      <label>Category<select className={inputStyle} name="category" defaultValue={d.category}>
        {['Opening', 'Midday', 'Closing'].map(c => <option key={c}>{c}</option>)}
      </select></label>
      <label className="sm:col-span-2">Instructions<textarea className={inputStyle} name="description" defaultValue={d.description} maxLength={2000} /></label>
      <label>Start date<input className={inputStyle} type="date" required name="start" min="2000-01-01" max="2199-12-31" value={startDate} onChange={e => setStartDate(e.target.value)} /></label>
      <label>Repeats<select className={inputStyle} value={repeat} onChange={e => setRepeat(e.target.value)}>
        {recurrenceOptions.map(([v, title]) => <option key={v} value={v}>{title}</option>)}
      </select></label>
      {repeat === 'FREQ=WEEKLY' && <fieldset className="sm:col-span-2">
        <legend>Days of the week</legend>
        <div className="mt-1 flex flex-wrap gap-3">
          {weekdays.map((day, index) => <label key={day} className="flex items-center gap-1">
            <input type="checkbox" checked={days.includes(day)} onChange={e =>
              setDays(e.target.checked ? [...days, day] : days.filter(selected => selected !== day))} />
            {weekdayNames[index]}
          </label>)}
        </div>
      </fieldset>}
      {repeat === 'custom' && <label>Recurrence rule<input className={inputStyle} name="rule" required
        defaultValue={rule} placeholder="FREQ=WEEKLY;BYDAY=MO,WE,FR" /></label>}
      {repeat && <label>End date (optional)<input className={inputStyle} type="date" name="end" min={startDate} max="2199-12-31" defaultValue={d.endDate ?? ''} /></label>}
      <label>Schedule<select className={inputStyle} value={mode} onChange={e => setMode(e.target.value as DefinitionInput['scheduleMode'])}>
        <option value="all_day">All day</option><option value="timed">At specific times</option>
      </select></label>
      {mode === 'all_day'
        ? <label>Due time (optional)<input className={inputStyle} {...timeInputProps([d.dueTime ?? ''])} name="due" value={dueTime} onChange={e => setDueTime(e.target.value)} /></label>
        : <fieldset className="space-y-2">
          <legend>Store-local times</legend>
          {times.map((time, index) => <div key={index} className="flex items-center gap-2">
            <input {...timeInputProps(d.scheduledTimes)} required aria-label={`Scheduled time ${index + 1}`}
              className={inputStyle} value={time} onChange={e =>
                setTimes(times.map((previous, i) => i === index ? e.target.value : previous))} />
            {times.length > 1 && <button type="button" aria-label={`Remove time ${index + 1}`}
              onClick={() => setTimes(times.filter((_, i) => i !== index))}>Remove</button>}
          </div>)}
          <button type="button" className="text-teal-700" onClick={() => setTimes([...times, ''])}>Add time</button>
        </fieldset>}
      <label>Reading unit (optional)<input className={inputStyle} name="unit" maxLength={32} defaultValue={d.numericUnit ?? ''} /></label>
      <label>Minimum reading<input className={inputStyle} type="number" step="any" name="min" defaultValue={d.numericMin ?? ''} /></label>
      <label>Maximum reading<input className={inputStyle} type="number" step="any" name="max" defaultValue={d.numericMax ?? ''} /></label>
    </fieldset>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <button type="submit" disabled={busy || outdated} className="rounded-lg bg-teal-700 px-4 py-2 text-sm text-white disabled:opacity-50">
      {busy ? 'Saving…' : 'Save changes'}
    </button>
    <button type="button" disabled={busy} onClick={onCancel} className="ml-3 text-sm">{outdated ? 'Reload definitions' : 'Cancel'}</button>
  </form>
}

export function TaskDefinitionEditor({ brandId, locationId, locationName, onSaved }: {
  brandId: string; locationId: string; locationName: string; onSaved: () => void
}) {
  const refreshChecklist = useRef<(() => void) | null>(null)
  useLayoutEffect(() => {
    refreshChecklist.current = onSaved
    return () => { refreshChecklist.current = null }
  }, [onSaved])
  const [open, setOpen] = useState(false)
  const [definitions, setDefinitions] = useState<EditableDefinition[] | null>(null)
  const [selected, setSelected] = useState<EditableDefinition | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!open) return
    let current = true
    editableDefinitions.list(brandId, locationId)
      .then(result => { if (current) setDefinitions(result.definitions) })
      .catch(err => { if (current) setError(err.message) })
    return () => { current = false }
  }, [open, brandId, locationId, revision])

  function refresh() {
    setSelected(null)
    setDefinitions(null)
    setError('')
    setRevision(r => r + 1)
  }

  return <section className="rounded-xl border border-stone-200 bg-white p-4 space-y-3">
    {selected ? <>
      <h2 className="font-semibold">Edit {selected.name}</h2>
      <p className="text-sm">{selected.locationId ? locationName : 'All stores in this brand'}</p>
      <EditForm key={selected.id} definition={selected} onCancel={refresh} onSave={async input => {
        await editableDefinitions.save(selected.id, input)
        if (!refreshChecklist.current) return
        setNotice('Task definition saved.')
        refresh()
        refreshChecklist.current()
      }} />
    </> : <>
      <button type="button" aria-expanded={open} className="text-sm font-semibold text-teal-700"
        onClick={() => { refresh(); setNotice(''); setOpen(!open) }}>Edit task definitions</button>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {open && error && <p role="alert">{error} <button onClick={refresh}>Retry</button></p>}
      {open && !error && !definitions && <p role="status">Loading definitions…</p>}
      {open && definitions?.length === 0 && <p>No active definitions to edit at this store.</p>}
      {open && definitions && definitions.length > 0 && <ul>{definitions.map(d => <li key={d.id}>
          <button type="button" className="w-full border-t border-stone-100 py-2 text-left text-sm" onClick={() => { setNotice(''); setSelected(d) }}>
            {d.name} · {d.locationId ? locationName : 'All stores in this brand'}
          </button>
        </li>)}</ul>}
    </>}
  </section>
}
