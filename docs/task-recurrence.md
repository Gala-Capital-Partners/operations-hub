# Task recurrence storage contract

Status: definition creation, bounded recurrence-date expansion, and controlled
instance insertion are implemented. Definition creation now generates its initial
instances atomically. The daily GitHub Actions workflow runs the scheduler command.

## Backend recurrence validation

`server/src/scheduling/recurrence.ts` uses pinned `rrule` 2.8.1 to parse rules
and check that `start_date` is an occurrence. The task-definition validator calls
it after checking calendar dates. SQL's existing recurrence CHECK remains a
structural guard; it intentionally permits more syntax than this API subset.
No new SQL migration is needed for recurrence validation.

Accepted API subset (a deliberate initial support boundary, not the full RFC):

| Field | Supported values |
| --- | --- |
| FREQ | DAILY, WEEKLY, MONTHLY, YEARLY |
| INTERVAL | Integer 1–366; library default is 1 |
| COUNT | Integer 1–73049; counts dates, not individual time slots |
| BYDAY | Unique MO–SU weekdays, WEEKLY only; no ordinal weekdays |
| WKST | MO–SU, WEEKLY only; library default is Monday |
| BYMONTHDAY | Unique integers -31 through -1 or 1 through 31, MONTHLY/YEARLY only |
| BYMONTH | Unique integers 1–12, YEARLY only |

An omitted selector uses the library's DTSTART defaults (for example a monthly
rule without BYMONTHDAY uses start_date's day of month). A missing calendar date,
such as February 31, is skipped by the recurrence library rather than clamped.
Unknown/duplicate keys, BYSETPOS, time-of-day selectors, embedded dates/timezones,
prefixes, multiline text, and lowercase syntax are rejected. Numeric values and
selector lists are canonicalized; FREQ is always stored first. The normalizer
trims outer whitespace before validation. The canonical returned value must be
persisted, not the original request string.

`start_date` must be the first matching date: a Monday start with BYDAY=TU is
rejected. Null recurrence means one-off and requires null end_date. Recurring
end_date is optional and inclusive and cannot precede start_date; the future
generator must apply it independently of the RRULE. Validation only evaluates
the start day with the library; it does not enumerate the schedule or guarantee
the performance of future expansion. Dates use UTC midnight as neutral calendar
representations, not actual location timestamps.

Examples:

- `FREQ=DAILY;INTERVAL=2`: every other day starting on start_date.
- `FREQ=WEEKLY;BYDAY=MO,WE,FR`: start_date must be one of those weekdays.
- `FREQ=MONTHLY;BYMONTHDAY=-1`: last day of each month, with a matching start_date.
- `FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29`: leap-day recurrence.

Multiple occurrences per date still come from scheduled_times. For example,
COUNT=3 with two time slots yields up to six instances per eligible location,
subject to end_date and the DST policy below. Confirm that UI wording with the team.

## Shared generation service

`server/src/scheduling/generator.ts` exports:

- `occurrenceDates(definition, window)`: pure expansion of inclusive local dates.
- `loadManagerGenerationDefinition(client, definitionId)`: authorized input reader.
- `loadSchedulerGenerationDefinitions(client)`: scheduler-only input reader.
- `generateTaskInstances(client, definition, window, mode)`: shared database call,
  returning matching dates and the number of newly inserted instances.

The caller owns the transaction. A manager calls the service inside
`withUserTransaction` with a verified actor. The scheduler uses its dedicated
login and `SET LOCAL ROLE operations_hub_scheduler`. Do not expose raw date arrays
or accept definition snapshots/version tokens/timezone filters from browser input: the backend
loads the authoritative schedule and expands it itself.

The low-level service takes explicit inclusive calendar windows of at most 62 days.
`generationWindow(now, timezone, catchUpDays)` chooses today through six days ahead
(seven dates). It uses each store's timezone, never the server's timezone, and
adds calendar days rather than elapsed local hours. `generateRollingTaskInstances`
groups eligible stores by timezone and passes that timezone to SQL, which filters
stores before insertion. A brand spanning midnight boundaries gets separate local
windows, not the union of dates inserted at every store. Timezone lists come from
the authorized SQL input readers, not request fields.

Both creation and the scheduler default to zero catch-up: no past local
days are generated, but today's slots
are included even if their times have passed. A definition starting after the
seven-day horizon is saved with no instances yet. Already-ended definitions also
produce none. The initial run and definition creation share `withUserTransaction`;
any generation failure rolls back both. The existing 201 response shape is unchanged.

Routine generation prepares today through six days ahead and does not create
historical incomplete tasks for newly created definitions or reactivated stores.
The optional nonzero catch-up argument is an explicit backfill override, not a
scheduler default. Before using it, establish which definitions/stores were
eligible on each historical date; the helper does not reconstruct creation or
activation history. Existing completion/history is never overwritten.

The daily workflow runs at 10:17 UTC and accepts manual runs on `main`. Before
the demo, verify a hosted run with the restricted scheduler credential and
inspect its summary. See [Running the task scheduler](../server/README.md#running-the-task-scheduler)
for setup, local commands, and failure recovery.

The original start date anchors INTERVAL and COUNT on every call. end_date clips
the window; a one-off emits only start_date. COUNT counts calendar dates, not slots
or successful inserts. A date with a skipped DST slot still counts toward COUNT.
Expansion uses `between`, never unbounded `all`. Supported date-only frequencies
and the 2000–2199 domain bound traversal; callers must still batch large jobs.

SQL chooses active target stores and times and copies snapshots from the database.
Brand-wide definitions expand across active stores in that brand. Store-specific
definitions target only their assigned store. Reruns never overwrite existing
instances or completion history.

Input readers return an opaque content-version token. Both generation entry
points require it. If the definition differs from the loaded schedule, SQL raises
40001; roll back the transaction, reload inputs and recalculate dates before a
bounded retry. The token excludes timestamp serialization to avoid JS precision
or session-timezone differences. Changes after the checked snapshot take effect
on later runs; this is not reconciliation of previously generated instances.

DST policy for this implementation:

- Timed gap: skip a nonexistent wall time, without shifting it into another slot.
- Timed fold: generate once using PostgreSQL's standard-time interpretation
  (the later instant in a normal fall-back transition).
- All-day: use PostgreSQL's local-midnight anchor, matching the existing CHECK.
  Skip wholly missing local dates rather than assigning them to the next day.

These are explicit implementation choices to confirm with the product owner
before enabling production scheduling. In particular, this fold choice differs
from the earlier proposal to use the earlier instant.

The new generator migration is an unmerged draft; its entry points now accept
`(uuid, date[], text, text DEFAULT NULL)` including the required version and
optional target-timezone filter. The input readers also return target_timezones. If an earlier draft was
already applied to a retained local database, do not assume migration up will
replay it. Use a reviewed forward migration, or rebuild only a disposable database.
The hosted scheduler provisioning script is optional until scheduling is enabled.

Tests: `server/test/generator.test.ts` covers recurrence windows/COUNT/INTERVAL and
service calls; `supabase/tests/task_instance_generator_verification.sql` covers
permissions, targets, snapshots, idempotency, DST, stale versions and input guards.
The disposable concurrency harness also checks duplicate generation across calls.

## Generator quick reference

- Use RRULE for dates and `task_definitions.scheduled_times` for timed slots.
- All-day mode emits one local-midnight anchor per matching date; timed mode
  emits one occurrence per configured time, subject to the agreed DST policy.
- Copy mode, timezone, instructions and numeric units/bounds into each instance.
- Reuse the same scheduled instant on retries; never overwrite historical rows.
- Do not use `scheduled_at` as an automatic visibility cutoff or deadline.
- Deactivation stops generation and cancels future uncompleted occurrences per
  store-local date; see [task-definition deactivation](task-deactivation.md).
- Generation and definition writers are implemented; direct runtime table
  writes remain denied. Creation and scheduled runs both use the shared generator. See
  [task completion](task-completion.md).

## Editing an active definition

Each occurrence records its definition revision. A future completion from an older
revision can be reopened once its scheduled day arrives at the store. Until then,
reopening it returns HTTP 409, preserving the completed snapshot.

Managers can revise a definition within its existing brand or store scope. Saving a
changed definition cancels future open occurrences and generates the revised schedule
through the end of the normal seven-day window. Each store keeps its local edit day,
earlier dates and all completed occurrences. The nightly scheduler observes the same
cutoff. A stale revision returns HTTP 409 so the manager can reload the current fields.

A completed future occurrence still owns its original slot. For example, if a store
already completed tomorrow’s 10:00 task and a manager moves it to 11:00, tomorrow’s
checklist shows the completed 10:00 entry and the new open 11:00 entry. An edit that
keeps the same slot preserves just the completed entry there.

## Ownership and scope

GCP's kickoff calls for RRULE recurrence through a library and an idempotent
`materialize_task_instances(run_date)` operation. Student A provides the schema,
constraints, permissions, and SQL verification. This task-definition creation
work also implements backend recurrence validation with rrule 2.8.1. The shared
generation service supports on-create generation and the daily scheduler.
Coordinate that work with the team and reuse the contract documented here.

## Database contract

- `recurrence_rule`: NULL for a one-off on `start_date`; otherwise an uppercase,
  single-line RRULE value without the `RRULE:` prefix. FREQ must come first.
- The structural check permits DAILY, WEEKLY, MONTHLY, or YEARLY frequencies and
  limits the value to 512 characters. It does not validate all keys, combinations,
  numeric ranges, or calendar semantics.
- Embedded DTSTART, TZID, UNTIL, time-of-day selectors, RDATE, EXDATE, EXRULE,
  and RRULE fields are rejected. Store the date boundaries in their own columns.
- `start_date` and optional inclusive `end_date` are local calendar dates between
  2000-01-01 and 2199-12-31. End cannot precede start. One-off tasks require a
  NULL end date.
- `schedule_mode` is `all_day` (the legacy/default mode) or `timed`.
- `scheduled_times` is a non-null `time[]`, defaulting to an empty array.
  Timed definitions need at least one local time; all-day definitions need none.
  A pure immutable helper checks one dimension, conventional 1-based indexing,
  no NULL elements, no duplicate times, and no 24:00. Midnight is allowed.
  Array order has no meaning; sort times when displaying or expanding them.
- Mode, times and due time must be changed in ONE statement. Immediate CHECKs
  enforce a valid final row. There are no child-table or schedule triggers.
- `due_time` is permitted only for all-day definitions; timed definitions require
  NULL. This avoids assigning one daily deadline to several timed occurrences.
  Exact all-day overdue/DST behavior and timed deadlines remain future decisions.
- Instances are unique by `(definition_id, location_id, scheduled_at)`. Multiple
  timed occurrences on the same local date are allowed; equivalent instants with
  different UTC-offset notation still collide.
- `scheduled_at` is a required finite instant identifying the occurrence, not a
  generation/completion timestamp or a deadline. `scheduled_day` must equal its
  local date in `timezone_snapshot`.
- `is_all_day_snapshot` is required. All-day instances use PostgreSQL's local
  midnight conversion as a deterministic anchor, not a midnight deadline. A
  partial unique index also limits all-day instances to one per definition,
  location, and local date. Existing date-only instances are upgraded as all-day;
  their due times are preserved. Neither new column has a default.
- For unusual midnight timezone transitions, the all-day anchor follows
  PostgreSQL's conversion. A wholly skipped local date is rejected by the date
  consistency constraint. Generators must match this convention; they must not
  silently move an occurrence to a different local date.
- Instances snapshot name, description, category, due time, and location timezone.
  Conversion checks reject timezone names PostgreSQL cannot resolve, but do not
  restrict its accepted names to IANA names; controlled writers must validate IANA
  zones and copy the location timezone rather than trusting client input.

Examples of storage values are `FREQ=DAILY` and `FREQ=WEEKLY;BYDAY=MO,WE,FR`.
Database acceptance alone does not establish that a schedule is supported by the
application. Agree on the supported RRULE subset with the team before enabling
schedule creation.

## Recurrence invariants and remaining integration requirements

Use a recurrence library for semantic validation and calendar calculation.
Validate before persistence and again when processing stored schedules; reject
unsupported or invalid rules with a useful error instead of silently skipping
or changing occurrences. Normalize rules to match the database storage format.
Define how DTSTART matches the rule and preserve the original start/count across
separate generation runs. Bound evaluation and backfills, and test performance;
a bounded output window alone does not guarantee bounded computation.

Derive each location's calendar day using its validated IANA timezone. Keep
calendar dates distinct from due timestamps. Define DST behavior before adding
exact overdue/reminder timestamps. Copy the actual location timezone into each
instance, preserving historical snapshots when definitions or locations change.

Materialization must check active definitions, brands, and locations; enforce
location-specific targets; and use an authorized database write path. Repeated
and concurrent runs must avoid duplicate instances without overwriting existing
snapshots, completion state, or history. For schedule changes, apply the store-local edit cutoff described above.

## Verification and remaining work

`supabase/tests/task_schema_verification.sql` verifies schema constraints and
default-deny privileges. Run it through the disposable database harness:

```bash
python3 supabase/tests/location_assignment_concurrency.py
```

Task-instance read RLS and controlled completion/reopening exist;
definition/history policies and definition writers remain follow-up work. The SQL tests do
not prove recurrence evaluation, materialization idempotency, or scheduler
behavior. Those require tests alongside their future implementation.

## Scheduling integration still required

Definition storage uses date-only RRULE plus an explicit local-time array. For example,
`FREQ=DAILY`, mode `timed`, and `scheduled_times = ARRAY[TIME '10:00', TIME '14:00', TIME '18:00']` represent three
occurrences per matching date at each eligible location. The generator converts
those local date/time pairs in the location timezone into scheduled instants.
Hourly RRULEs remain unsupported; fixed times implement the multiple-daily MVP.
RRULE COUNT counts matching dates in this split model, not the expanded time slots.
Confirm the UI wording and test that distinction in the generator.

The generator implementer and database owner must agree on DST gap/fold handling before
enabling timed generation. Do not silently let a library normalize missing times.
For a repeated fall-back wall time, storage can distinguish both instants; this
is not a decision that the generator should produce both. Do not normalize away
UTC offsets when constructing occurrence identity.

On retries, calculate the same scheduled instant and preserve existing rows and
snapshots. A schedule or timezone edit that changes instants may create different
keys; uniqueness alone cannot reconcile already-generated future tasks. The edit transaction cancels superseded open slots before regenerating the schedule.

`task_occurrence_verification.sql` covers multiple daily occurrences, duplicate
instants, all-day uniqueness, local-date consistency, session-timezone independence,
and fall-back representation. These tests do not prove recurrence generation or
end-to-end scheduler idempotency.

## Definition storage verification and access

`task_definition_times_verification.sql` checks mode/array consistency, atomic
row updates, invalid/duplicate/NULL/multidimensional times, deadline restrictions,
and denied runtime access. Existing definition RLS and write restrictions apply
to the new columns. No separate table, cross-row validator, or deferred schedule
trigger is used. The edit API uses a revision check to prevent lost updates. The array has no per-slot IDs or metadata; those would warrant revisiting
a child-table model.

The materializer maps `schedule_mode = 'all_day'` to `is_all_day_snapshot = true`,
and copies NULL due time for timed occurrences. Existing instance snapshots are
not rewritten when a definition changes.

This migration replaces an unreleased draft under the same filename. If that
older child-table draft was applied in a retained database, do not assume migration
replay upgrades it: rebuild only a disposable database or prepare an explicit
forward migration preserving its time rows.

Timezone conversions use PostgreSQL's installed timezone rules. A tzdata update
may change historical conversions and affect CHECK validation during updates or
restore; verify affected data during timezone-rule upgrades. Stored instants are
not automatically recalculated.

## Completion data

Numeric readings and plain-text notes are independently optional. There is no
required-reading flag to copy. Continue snapshotting numeric units and bounds;
validate supplied readings against the snapshots. Notes have a 2000-character
limit on instances and completion events. Absent notes use NULL; non-NULL notes
must contain a non-whitespace character. APIs should normalize blank input to
NULL before persistence. Clearing completion on reopening must
clear current value and notes without changing earlier events. These fields do
not affect date/time generation or occurrence identity.
