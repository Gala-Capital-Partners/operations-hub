# Operations Hub — QA Checklist

Owner: Student C — CI/CD, Infrastructure, and QA
Scope: `main`, with real sign-in and database-backed tasks
Status: This document defines test cases. It does not certify that they pass; results go in a test run record (section 9).

## 1. What Is Real and What Is Mock

| Area | State on `main` | How it is tested |
| --- | --- | --- |
| Sign-in | Supabase email and password; profile, role, brand and locations come from `GET /api/me` | Manual (section 5), Playwright `supabase-auth` |
| Access control | Enforced in PostgreSQL (row-level security and scoped permissions), not only in the UI | SQL verification files in CI, manual isolation cases |
| Daily tasks | Task instances in the database: list, complete, reopen, readings and notes | Manual, Playwright `supabase-tasks`, SQL files |
| Task definitions | Created through `POST /api/task-definitions`; no create screen on `main` yet | API cases, SQL files |
| Task generation | Instances created on definition creation; a daily GitHub Actions job adds the next seven days | SQL files, deployment checks (section 7) |
| Manager rollup | Dashboard "Task Completion by Location" panel from `GET /api/task-instances/summary` | Manual, route tests, SQL file |
| Demo mode | Preview role picker with the in-memory `/api/tasks` prototype | Playwright demo suites, `server/test/tasks.test.ts` |
| Knowledge, Training, Compliance, sales and other dashboard numbers | Mock data | Render and access only; mock numbers are not evidence of integration |

## 2. Local Setup

Use Node.js 22 or later and Docker. Run commands from the repository root.

1. Install dependencies: `npm ci`.
2. Start local Supabase with seed data and configure `server/.env` and `client/.env.local`, following [Local seed data and sign-in](../supabase/README.md#local-seed-data-and-sign-in). The seed account passwords are listed there; do not copy them into test records.
3. Start the backend: `npm run dev:server`. Start the frontend in a second terminal: `npm run dev:client`.
4. Open http://localhost:3000. Health check: http://localhost:4000/api/health.

The seed creates task instances from three days before to seven days after the day it runs. Run `npx supabase db reset --local` to restore the seed and move that window.

Seed accounts used below:

| Account | Role | Scope |
| --- | --- | --- |
| `alex.chen@opshub.test` | Organization Admin | Both brands (BurgerCraft, Taco Verde) |
| `maria.santos@opshub.test` | Brand Admin | BurgerCraft, 4 locations |
| `jordan.lee@opshub.test` | Location Manager | BurgerCraft · Downtown Flagship |
| `sam.rivera@opshub.test` | Employee | BurgerCraft · Downtown Flagship |
| `taylor.kim@opshub.test` | Location Manager | Taco Verde · Harbor View |

For API cases, get an access token from local Supabase Auth (use the anon/publishable key from `npx supabase status`):

```bash
curl -s "$SUPABASE_URL/auth/v1/token?grant_type=password" \
  -H "apikey: $SUPABASE_PUBLISHABLE_KEY" -H "Content-Type: application/json" \
  -d '{"email":"jordan.lee@opshub.test","password":"<seed password>"}'
```

Send the returned `access_token` as `Authorization: Bearer <token>`. Mutating tests run only against local Supabase or a designated QA environment, never the shared project's real data.

## 3. Recording Results

Statuses: **Not run**, **Pass**, **Fail**, **Blocked**, **Not applicable**. Explain blocked and not-applicable cases. A failed case links to a bug report (section 10) and evidence.

Priority: **P0** = core flow or release blocker; **P1** = important; **P2** = supplementary.

## 4. Automated Checks

| Check | Command | Runs in CI |
| --- | --- | --- |
| Frontend lint, backend typecheck, backend tests, builds | `npm run check` | Yes, on every pull request and every push to `main` |
| Database migrations and SQL verification files | `python3 supabase/tests/location_assignment_concurrency.py` (needs Docker) | Yes, same triggers |
| Playwright demo suites | `cd e2e && npm test` | No, run manually |
| Playwright real sign-in and database task suites | `cd e2e && E2E_SUPABASE=1 npm test` (needs local Supabase) | No, run manually |

Record the result of each before a release, with the commit it ran on. A green build is not evidence that a feature works.

## 5. Manual Cases on Local Supabase

### Sign-in and session

| ID | Priority | Steps | Expected result |
| --- | --- | --- | --- |
| AUTH-01 | P0 | Open `/` signed out. | The sign-in screen asks for email and password; there is no demo role picker. |
| AUTH-02 | P0 | Sign in as each seed account. | Each lands on the dashboard with their own name, role, brand and location count. |
| AUTH-03 | P1 | Sign in with a wrong password. | An error appears; the user stays on the sign-in screen. |
| AUTH-04 | P1 | Reload while signed in; then sign out and open `/dashboard` directly. | The session survives the reload; after sign-out the app returns to sign-in. |
| AUTH-05 | P1 | As the Organization Admin, switch between BurgerCraft and Taco Verde. | The brand and its location count change. Only the Organization Admin sees the brand switcher. |
| AUTH-06 | P1 | Sign in as the Taco Verde manager after choosing BurgerCraft on the login screen, if offered. | The user lands in Taco Verde. |

### Daily tasks

| ID | Priority | Steps | Expected result |
| --- | --- | --- | --- |
| TASK-01 | P0 | As the employee, open Tasks. | Today's tasks for Downtown Flagship appear, grouped by shift; timed tasks show local times. |
| TASK-02 | P0 | As the employee, complete an open task; reload. | The task stays completed with who completed it and when. |
| TASK-03 | P0 | As the employee, try to reopen a completed task. | Reopening is not available. |
| TASK-04 | P0 | As the location manager, reopen that task; reload. | The task is open again. |
| TASK-05 | P1 | Complete a task that asks for a reading with a value outside its bounds; then a valid value with notes. | The out-of-bounds value is rejected with a message; the valid value and notes are saved and shown. |
| TASK-06 | P1 | Use Previous day, Next day and Today. | The list changes to that day; past days show completion history. |
| TASK-07 | P1 | As the Brand Admin, open Tasks and choose each location. | All four BurgerCraft locations are listed; tasks are view only (no completing). |
| TASK-08 | P1 | Complete the same task in two browser windows at about the same time. | One succeeds; the other shows a conflict or refreshes to completed. No duplicate completion. |

### Manager rollup (dashboard)

| ID | Priority | Steps | Expected result |
| --- | --- | --- | --- |
| RPT-01 | P0 | Sign in as the location manager and open the dashboard. | "Task Completion by Location" shows only Downtown Flagship, with completed, open and total counts for today. |
| RPT-02 | P0 | Sign in as the Brand Admin. | All four BurgerCraft locations appear, including any with no tasks ("No tasks scheduled"). No Taco Verde location appears. |
| RPT-03 | P1 | Sign in as the Organization Admin. | Locations from both brands appear. |
| RPT-04 | P0 | Sign in as the employee. | The rollup panel is not shown. |
| RPT-05 | P0 | As the employee complete a task, then refresh the manager's dashboard. | The manager's completed and open counts change by one. |
| RPT-06 | P1 | Compare one location's counts with its task list for today. | The numbers match. |

### Access and isolation

| ID | Priority | Steps | Expected result |
| --- | --- | --- | --- |
| ACC-01 | P0 | As the Taco Verde manager, open Tasks and the dashboard. | Only Harbor View and Taco Verde data appear; no BurgerCraft task or location. |
| ACC-02 | P0 | As the employee, open Compliance directly by URL. | The user is redirected; Compliance is not in the menu. |
| ACC-03 | P0 | As the employee, call `GET /api/task-instances?locationId=<Harbor View id>&date=<today>`. | 403 `TASK_OPERATION_FORBIDDEN`. |
| ACC-04 | P0 | As the employee, call `GET /api/task-instances/summary?date=<today>`. | 403 `REPORT_FORBIDDEN`. |
| ACC-05 | P0 | As the BurgerCraft manager, complete a Harbor View task instance by ID through the API. | 403; the task stays open. |
| ACC-06 | P1 | Deactivate a test user or remove their location assignment in local Studio; reload the app as that user. | They lose access to that location's tasks and rollup. |

### API

| ID | Priority | Request | Expected result |
| --- | --- | --- | --- |
| API-01 | P0 | `GET /api/health` | 200 `{ "status": "ok" }`. |
| API-02 | P0 | `GET /api/me` with and without a token. | 200 with profile and access; 401 without a token. |
| API-03 | P1 | `GET /api/task-instances` with a bad `locationId`, a bad date such as `2026-02-30`, or no token. | 400 `INVALID_LOCATION_ID` or `INVALID_DATE`; 401 without a token. |
| API-04 | P0 | `POST /api/task-instances/:id/complete` twice for the same task. | 200, then 409 `TASK_STATE_CONFLICT`. |
| API-05 | P0 | `POST /api/task-instances/:id/reopen` as the manager, then as the employee on another completed task. | 200 for the manager; 403 for the employee. |
| API-06 | P1 | Complete with a non-number `recordedValue`, notes over 2000 characters, or an unknown body field. | 400; nothing is saved. |
| API-07 | P0 | As the location manager, `POST /api/task-definitions` for their own location, starting today. | 201; new instances for that location appear in `GET /api/task-instances`. |
| API-08 | P0 | Repeat API-07 as the employee, and as the manager for a Taco Verde location. | 403 both times; nothing is created. |
| API-09 | P1 | `GET /api/task-instances/summary` with a missing or impossible date. | 400 `INVALID_DATE`. |

### General UI

| ID | Priority | Steps | Expected result |
| --- | --- | --- | --- |
| UI-01 | P1 | Repeat AUTH-02, TASK-01 and RPT-01 at about 390 px wide. | Navigation, task list and rollup are usable without sideways scrolling. |
| UI-02 | P1 | Stop the backend and open Tasks and the dashboard; restart it and retry. | Clear errors with Retry; the UI never claims a failed save succeeded. |
| UI-03 | P1 | Watch the browser console and network tab during the core flows. | No unexplained errors or failed requests. |
| UI-04 | P2 | Complete a task using only the keyboard. | Controls are reachable and focus is visible. |
| UI-05 | P1 | Open Knowledge, Training and Compliance with allowed roles. | Each renders; mock data is noted as mock in the results. |

### Demo mode

Run without the Supabase variables in `client/.env.local`. The Playwright demo suites and `server/test/tasks.test.ts` cover the prototype in detail.

| ID | Priority | Steps | Expected result |
| --- | --- | --- | --- |
| DEMO-01 | P2 | Enter with the preview role picker; create, complete and delete a task. | The prototype works and does not touch the database. |

## 6. Cases to Add When Open Pull Requests Merge

These features are in pull requests #22–#27, not on `main` yet. Write full cases for each once it merges:

- Task creation and dashboard changes (#22): create a task from the UI; the rollup panel still appears for managers.
- Deactivating task definitions (#23, #25): future open tasks are cancelled, completed history stays, and the rollup no longer counts cancelled tasks.
- Editing task definitions (#27): changes affect future tasks only, as documented.
- Store invitations and access (#24, #26): an invited employee can sign in to the right store; revoked access is removed at once.

## 7. Deployment Checks

Run after a merge to `main` and before the final demo.

- [ ] **CI on `main`** passes on the commit being released.
- [ ] **Deploy database** ran for every merge that changed `supabase/migrations/`, both jobs passed, and the dry-run list matched the new migrations.
- [ ] **Generate task instances** ran in the last day without failures; tomorrow's tasks exist on the shared project.
- [ ] **Vercel**: frontend and backend production deployments are Ready for the same commit; record both URLs.
- [ ] The deployed frontend calls the deployed backend, not localhost, and CORS allows it.
- [ ] Smoke test on the deployed app with a designated test account: sign in, open Tasks, open the dashboard.
- [ ] No passwords, keys or seed accounts exist in the shared project or in the repository.

## 8. Known Gaps

- Overdue rules are not decided ([task-recurrence.md](task-recurrence.md)), so the rollup shows open tasks, not overdue ones.
- Playwright suites do not run in CI; they need a local stack.
- Full Supabase-authenticated HTTP tests for task-definition creation do not exist yet.
- Knowledge, Training, Compliance and sales figures are mock data.

## 9. Test Run Record

Copy this section for each run. Every case starts as **Not run**.

| Field | Value |
| --- | --- |
| Tester | |
| Date and time | |
| Commit | |
| Environment and URLs | |
| Browser and operating system | |
| Automated checks result (section 4) | |

| Case ID | Status | Actual result / evidence | Bug reference |
| --- | --- | --- | --- |
| AUTH-01 | Not run | | |
| TASK-01 | Not run | | |
| RPT-01 | Not run | | |
| ACC-01 | Not run | | |
| API-01 | Not run | | |

Add a row for every case run or excluded, then total the pass, fail, blocked, not-applicable and not-run counts.

## 10. Bug Report Template

```text
Title:
Severity / user impact:
Environment and commit:
Related test case:
Account and role used:
Steps to reproduce:
1.
2.
3.
Expected result:
Actual result:
Evidence (screenshot, request/response, or log):
How often it happens:
```

Remove tokens, passwords and personal information from evidence. Retest fixed bugs and rerun the affected P0 cases.

## 11. Release Criteria

- [ ] All automated checks in section 4 pass on the release commit.
- [ ] Every P0 case passes.
- [ ] Every P1 failure or blocked case has a bug report the team has reviewed.
- [ ] Deployment checks in section 7 are complete.
- [ ] The run record names what was not tested, including the known gaps in section 8.
