import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import { API_URL } from './fixtures'

test.use({ trace: 'off' })

test('editing preserves today, replaces future slots and rejects a stale editor', async ({ page, request }) => {
  test.skip(process.env.E2E_DEFINITION_EDIT !== '1', 'Creates a definition in a disposable seeded database.')
  expect(['localhost', '127.0.0.1']).toContain(new URL(API_URL).hostname)
  const original = 'Headset test ' + randomUUID()
  await page.goto('/')
  await page.getByLabel('Email address').fill('jordan.lee@opshub.test')
  await page.getByLabel('Password').fill('opshub-local-dev')
  const profile = page.waitForRequest(r => r.url() === API_URL + '/me')
  await page.getByRole('button', { name: 'Sign in to OpsHub' }).click()
  const headers = { Authorization: (await profile).headers().authorization }
  const input = {
    brandId: '00000000-0000-4000-b000-000000000001', locationId: '00000000-0000-4000-c000-000000000001',
    name: original, description: '', category: 'Opening', startDate: '2020-01-01', recurrenceRule: 'FREQ=DAILY',
  }
  const create = await request.post(API_URL + '/task-definitions', { headers, data: input })
  expect(create.status()).toBe(201)
  const { id } = await create.json()
  await page.locator('aside').getByRole('link', { name: 'Tasks' }).click()
  const row = (name: string) => page.locator('[data-task-id]').filter({ has: page.getByText(name, { exact: true }) })
  // Finish one future occurrence before changing the schedule.
  const nextDay = page.getByRole('button', { name: 'Next day' })
  await nextDay.click()
  await nextDay.click()
  await row(original).getByRole('button', { name: 'Mark complete' }).click()
  await expect(row(original).getByRole('button', { name: 'Reopen task' })).toBeVisible()
  await page.getByRole('button', { name: 'Today', exact: true }).click()
  await page.getByRole('button', { name: 'Edit task definitions' }).click()
  await page.getByRole('button', { name: original + ' · Downtown Flagship' }).click()
  await page.getByLabel('Name', { exact: true }).fill(original + ' revised')
  await page.getByRole('combobox', { name: /^Schedule/ }).selectOption('timed')
  await page.getByLabel('Scheduled time 1').fill('09:00')
  await page.getByRole('button', { name: 'Add time' }).click()
  await page.getByLabel('Scheduled time 2').fill('09:00')
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Each scheduled time must be different.')).toBeVisible()
  await page.getByLabel('Scheduled time 2').fill('15:00')
  await page.getByRole('combobox', { name: 'Repeats' }).selectOption('FREQ=WEEKLY')
  await page.getByLabel('Wednesday').uncheck() // 2020-01-01 was a Wednesday.
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page.getByText('Choose at least one weekday', { exact: false })).toBeVisible()
  await page.getByRole('combobox', { name: 'Repeats' }).selectOption('FREQ=DAILY')
  await page.getByLabel('End date (optional)').fill('2019-12-31')
  await expect(page.locator('input[name="end"]:invalid')).toHaveCount(1)
  await page.getByLabel('End date (optional)').fill('')
  // Let the edit commit, then change the visible day before delivering its response.
  let releaseSave!: () => void
  const release = new Promise<void>(resolve => { releaseSave = resolve })
  let markCommitted!: () => void
  const committed = new Promise<void>(resolve => { markCommitted = resolve })
  await page.route(API_URL + '/task-definitions/' + id, async route => {
    const response = await route.fetch()
    markCommitted()
    await release
    await route.fulfill({ response })
  }, { times: 1 })
  await page.getByRole('button', { name: 'Save changes' }).click()
  await committed
  const isChecklist = (url: string) => url.startsWith(API_URL + '/task-instances?')
  const navigation = page.waitForResponse(r => isChecklist(r.url()))
  await nextDay.click()
  const visibleDay = new URL((await navigation).url()).searchParams.get('date')
  const refresh = page.waitForRequest(r => isChecklist(r.url()))
  releaseSave()
  expect(new URL((await refresh).url()).searchParams.get('date')).toBe(visibleDay)
  await expect(page.getByText('Task definition saved.')).toBeVisible()
  await expect(row(original + ' revised')).toHaveCount(2)
  await page.getByRole('button', { name: 'Today', exact: true }).click()
  await expect(row(original)).toHaveCount(1)
  await expect(row(original + ' revised')).toHaveCount(0)
  await page.getByRole('button', { name: 'Next day' }).click()
  await expect(row(original + ' revised')).toHaveCount(2)
  await expect(row(original)).toHaveCount(0)
  await nextDay.click()
  await expect(row(original).getByRole('button', { name: 'Reopen task' })).toBeVisible()
  await expect(row(original + ' revised')).toHaveCount(2)
  const conflict = await request.put(API_URL + '/task-definitions/' + id, { headers, data: { ...input, revision: 0 } })
  expect(conflict.status()).toBe(409)

  // Import submillisecond times through the edit API, then save a name-only UI change.
  for (const [index, mode] of (['timed', 'all_day'] as const).entries()) {
    const time = '09:15:00.123456'
    const data = { ...input, revision: 1 + index * 2, scheduleMode: mode,
      scheduledTimes: mode === 'timed' ? [time] : [], dueTime: mode === 'all_day' ? time : null }
    expect((await request.put(API_URL + '/task-definitions/' + id, { headers, data })).status()).toBe(200)
    await page.reload()
    await page.getByRole('button', { name: 'Edit task definitions' }).click()
    await page.getByRole('button', { name: original + ' · Downtown Flagship' }).click()
    await expect(page.getByLabel(mode === 'timed' ? 'Scheduled time 1' : 'Due time (optional)')).toHaveValue(time)
    await page.getByLabel('Name', { exact: true }).fill(original + ' precise')
    await page.getByRole('button', { name: 'Save changes' }).click()
    await expect(page.getByText('Task definition saved.')).toBeVisible()
    await page.getByRole('button', { name: original + ' precise · Downtown Flagship' }).click()
    await expect(page.getByLabel(mode === 'timed' ? 'Scheduled time 1' : 'Due time (optional)')).toHaveValue(time)
  }
})
