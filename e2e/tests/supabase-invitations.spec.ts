import { randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'

// Invitation URLs carry credentials. Keep them out of saved browser traces.
test.use({ trace: 'off' })

async function openEmail(page: Page, request: APIRequestContext, inbox: string, email: string) {
  let confirmation = ''
  await expect.poll(async () => {
    const search = await request.get(`${inbox}/api/v1/search`, { params: { query: `to:${email}` } })
    const { messages } = await search.json()
    if (!messages?.length) return false
    const response = await request.get(`${inbox}/api/v1/message/${messages[0].ID}`)
    const { HTML } = await response.json()
    confirmation = HTML.match(/href="([^"]*\/verify\?[^"]+)"/i)?.[1]?.replaceAll('&amp;', '&') ?? ''
    return Boolean(confirmation)
  }).toBe(true)
  await page.goto(confirmation)
}

// Opt in only with a disposable seeded stack and its local Mailpit inbox.
test('a brand admin invites, cancels, and revokes store access through the UI', async ({ page, browser, request, baseURL }) => {
  const inbox = process.env.E2E_INVITATION_INBOX
  test.skip(!inbox, 'Requires a disposable local Supabase and Mailpit.')
  expect(['localhost', '127.0.0.1']).toContain(new URL(inbox!).hostname)
  const email = `invite-${randomUUID()}@example.test`
  const recipient = await browser.newContext({ baseURL })
  try {
    await page.goto('/')
    await page.getByLabel('Email address').fill('maria.santos@opshub.test')
    await page.getByLabel('Password').fill('opshub-local-dev')
    await page.getByRole('button', { name: 'Sign in to OpsHub' }).click()
    await page.locator('aside').getByRole('link', { name: 'People' }).click()

    await page.getByLabel('Store', { exact: true }).selectOption({ label: 'Downtown Flagship' })
    await page.getByLabel('Email address').fill(email)
    await page.getByRole('button', { name: 'Send invitation' }).click()
    await expect(page.getByRole('status')).toContainText('Invitation email sent')
    await expect(page.getByRole('button', { name: 'Resend' })).toBeVisible()
    const invitedPage = await recipient.newPage()
    await openEmail(invitedPage, request, inbox!, email)
    await expect(invitedPage.getByLabel('Set a password')).toBeVisible()
    await invitedPage.reload()
    await expect(invitedPage.getByLabel('Set a password')).toHaveAttribute('required', '')
    await invitedPage.getByLabel('Full name').fill('Invitation test employee')
    await invitedPage.getByLabel('Set a password').fill('local-invitation-password')
    await invitedPage.getByRole('button', { name: 'Accept invitation' }).click()
    await expect(invitedPage).toHaveURL(/\/tasks$/)
    await expect(invitedPage.getByText('Downtown Flagship · BC-001')).toBeVisible()
    await invitedPage.locator('aside').getByRole('button', { name: 'Sign out' }).click()
    await invitedPage.getByLabel('Email address').fill(email)
    await invitedPage.getByLabel('Password').fill('local-invitation-password')
    await invitedPage.getByRole('button', { name: 'Sign in to OpsHub' }).click()
    await expect(invitedPage.locator('aside')).toBeVisible()

    await page.reload()
    await page.getByLabel('Store', { exact: true }).selectOption({ label: 'Downtown Flagship' })
    const member = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Store members' }) })
      .getByText(email, { exact: false }).locator('../..')
    page.once('dialog', prompt => prompt.accept())
    await member.getByRole('button', { name: 'Remove store access' }).click()
    await expect(page.getByRole('status')).toContainText('Store assignment removed')
    await invitedPage.reload()
    await expect(invitedPage.getByLabel('Email address')).toBeVisible()

    await page.getByLabel('Email address').fill(`cancel-${email}`)
    await page.getByRole('button', { name: 'Send invitation' }).click()
    page.once('dialog', prompt => prompt.accept())
    await page.getByRole('button', { name: 'Cancel invitation' }).click()
    await expect(page.getByText('No pending invitations.')).toBeVisible()
  } finally {
    await recipient.close()
  }
})


test('an employee can join a second store with their existing password', async ({ page, browser, request, baseURL }) => {
  const inbox = process.env.E2E_INVITATION_INBOX
  test.skip(!inbox, 'Requires a disposable local Supabase and Mailpit.')
  expect(['localhost', '127.0.0.1']).toContain(new URL(inbox!).hostname)
  const email = 'sam.rivera@opshub.test'
  const recipient = await browser.newContext({ baseURL })
  try {
    await page.goto('/')
    await page.getByLabel('Email address').fill('maria.santos@opshub.test')
    await page.getByLabel('Password').fill('opshub-local-dev')
    await page.getByRole('button', { name: 'Sign in to OpsHub' }).click()
    await page.locator('aside').getByRole('link', { name: 'People' }).click()
    await page.getByLabel('Store', { exact: true }).selectOption({ label: 'Midtown Mall' })
    await page.getByLabel('Email address').fill(email)
    await page.getByRole('button', { name: 'Send invitation' }).click()
    await expect(page.getByRole('status')).toContainText('Invitation email sent')
    const invitedPage = await recipient.newPage()
    await openEmail(invitedPage, request, inbox!, email)
    await invitedPage.getByLabel('Full name').fill('Sam Rivera')
    await invitedPage.getByLabel('Use my existing password').check()
    await invitedPage.getByLabel('Current password').fill('incorrect-local-password')
    await invitedPage.getByRole('button', { name: 'Accept invitation' }).click()
    await expect(invitedPage.locator('main').getByRole('alert')).toContainText('Could not verify')
    await invitedPage.getByLabel('Current password').fill('opshub-local-dev')
    await invitedPage.getByRole('button', { name: 'Accept invitation' }).click()
    await expect(invitedPage).toHaveURL(/\/tasks$/)

    await invitedPage.route('**/api/me', route => route.fulfill({ status: 503 }))
    await invitedPage.reload()
    await expect(invitedPage.locator('aside')).toBeVisible()
    await invitedPage.unroute('**/api/me')
    await page.reload()
    await page.getByLabel('Store', { exact: true }).selectOption({ label: 'Midtown Mall' })
    const row = page.getByText(email, { exact: false }).locator('../..')
    page.once('dialog', prompt => prompt.accept())
    await row.getByRole('button', { name: 'Remove store access' }).click()
    await expect(page.getByRole('status')).toContainText('Store assignment removed')

    await page.goto('/accept-invitation?invitation=' + randomUUID())
    await expect(page.locator('main').getByRole('alert')).toContainText('Reopen the link')
    await expect(page.getByLabel('Full name')).toHaveCount(0)
    await page.getByRole('button', { name: 'Not you? Sign out' }).click()
    await expect(page.locator('main').getByRole('alert')).toContainText('Open the invitation email')
  } finally {
    await recipient.close()
  }
})
