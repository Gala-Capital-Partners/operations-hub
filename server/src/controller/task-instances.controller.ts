import { type RequestHandler } from 'express';
import { withUserTransaction } from '../db/transaction.js';
import type {
  TaskInstanceStateRow,
  TaskInstanceListRow,
  TaskSummaryRow,
} from '../types/task-instance.js';
import { Pool } from 'pg';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const completeQuery = `
  SELECT id, completed_at, completed_by, recorded_value, notes
  FROM public.complete_task_instance($1, $2, $3)
`;

const reopenQuery = `
  SELECT id, completed_at, completed_by, recorded_value, notes
  FROM public.reopen_task_instance($1)
`;

const readQuery = `
  SELECT
    t.id,
    t.definition_id,
    identity_access.can_deactivate_task_definition(t.definition_id) AS can_deactivate,
    t.name_snapshot,
    t.description_snapshot,
    t.category_snapshot,
    t.scheduled_at,
    to_char(t.scheduled_day, 'YYYY-MM-DD') AS scheduled_day,
    t.is_all_day_snapshot,
    t.timezone_snapshot,
    t.due_time_snapshot,
    t.completed_at,
    t.completed_by,
    t.recorded_value,
    t.notes,
    t.numeric_unit_snapshot,
    t.numeric_min_snapshot,
    t.numeric_max_snapshot
  FROM public.task_instances AS t
  WHERE t.location_id = $1
    AND t.scheduled_day = $2
    -- Future occurrences cancelled by an edit or deactivation are kept for
    -- audit but are not part of any checklist.
    AND t.cancelled_at IS NULL
  ORDER BY t.scheduled_at, t.id
`;

// One row per active location where the caller has reports.read (the manager
// report permission; employees do not have it), including locations with no
// instances on that day (LEFT JOIN). A user who manages one store and works as
// an employee at another sees only the managed store. RLS still applies to
// every table; every role with reports.read at a location also has
// task_instances.read there, so the counts are complete. Keep in sync with
// supabase/tests/task_summary_verification.sql.
const summaryQuery = `
  SELECT
    l.id AS location_id,
    l.name AS location_name,
    l.store_number,
    l.timezone,
    b.id AS brand_id,
    b.name AS brand_name,
    count(t.id)::int AS total,
    count(t.completed_at)::int AS completed
  FROM identity_access.current_location_ids_with(
    'reports.read'
  ) AS permitted(location_id)
  JOIN public.locations AS l
    ON l.id = permitted.location_id
  JOIN public.brands AS b
    ON b.id = l.brand_id
  LEFT JOIN public.task_instances AS t
    ON t.location_id = l.id
    AND t.scheduled_day = $1
    AND t.cancelled_at IS NULL
  GROUP BY l.id, l.name, l.store_number, l.timezone, b.id, b.name
  ORDER BY b.name, l.name, l.id
`;

// Whether the caller holds reports.read at any scope. Separates "not allowed
// to see reports" (403) from "allowed, but no active stores" (empty 200).
const reportAccessQuery = `
  SELECT EXISTS (
    SELECT 1
    FROM identity_access.current_user_permissions() AS p
    WHERE p.permission_key = 'reports.read'
  ) AS allowed
`;

const locationAccessQuery = `
  SELECT EXISTS (
    SELECT 1
    FROM identity_access.current_location_ids_with(
      'task_instances.read'
    ) AS permitted(location_id)
    WHERE permitted.location_id = $1
  ) AS allowed
`;

// API readings use JS numbers; exact decimal precision is not preserved.
function toOptionalNumber(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function toCompletionResponse(row: TaskInstanceStateRow) {
  return {
    id: row.id,
    completedAt: row.completed_at,
    completedBy: row.completed_by,
    recordedValue: toOptionalNumber(row.recorded_value),
    notes: row.notes,
  };
}

function toTaskListResponse(rows: TaskInstanceListRow[]) {
  return rows.map((row) => ({
    id: row.id,
    definitionId: row.definition_id,
    canDeactivate: row.can_deactivate,
    name: row.name_snapshot,
    description: row.description_snapshot,
    category: row.category_snapshot,
    scheduledAt: row.scheduled_at,
    scheduledDay: row.scheduled_day,
    isAllDay: row.is_all_day_snapshot,
    timezone: row.timezone_snapshot,
    dueTime: row.due_time_snapshot,
    completedAt: row.completed_at,
    completedBy: row.completed_by,
    recordedValue: toOptionalNumber(row.recorded_value),
    notes: row.notes,
    numericUnit: row.numeric_unit_snapshot,
    numericMin: toOptionalNumber(row.numeric_min_snapshot),
    numericMax: toOptionalNumber(row.numeric_max_snapshot),
  }));
}

function toSummaryResponse(date: string, rows: TaskSummaryRow[]) {
  const locations = rows.map((row) => ({
    locationId: row.location_id,
    locationName: row.location_name,
    storeNumber: row.store_number,
    timezone: row.timezone,
    brandId: row.brand_id,
    brandName: row.brand_name,
    total: row.total,
    completed: row.completed,
    remaining: row.total - row.completed,
  }));

  const total = locations.reduce((sum, l) => sum + l.total, 0);
  const completed = locations.reduce((sum, l) => sum + l.completed, 0);

  return {
    date,
    totals: {
      locations: locations.length,
      locationsWithoutTasks: locations.filter((l) => l.total === 0).length,
      total,
      completed,
      remaining: total - completed,
    },
    locations,
  };
}

function mapTaskWriteError(err: unknown) {
  const code =
    err instanceof Error && 'code' in err
      ? err.code
      : undefined;

  switch (code) {
    case '22004':
    case '22023':
      return {
        status: 400,
        code: 'INVALID_TASK_INPUT',
        message: 'The supplied values do not meet the task requirements.',
      };

    case '42501':
      return {
        status: 403,
        code: 'TASK_OPERATION_FORBIDDEN',
        message: 'You are not authorized to perform this task operation.',
      };

    case '55000':
      return {
        status: 409,
        code: 'TASK_STATE_CONFLICT',
        // Already in the requested state, or the occurrence was cancelled.
        message: 'Task cannot be changed in its current state. Refresh and try again.',
      };

    default:
      return null;
  }
}

function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;

  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // Match the supported task-definition date range.
  if (year < 2000 || year > 2199) return false;
  if (month < 1 || month > 12) return false;

  const leapYear =
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

  const daysInMonth = [
    31, leapYear ? 29 : 28, 31, 30, 31, 30,
    31, 31, 30, 31, 30, 31,
  ];

  return day >= 1 && day <= daysInMonth[month - 1];
}

export function createTaskCompleteController(pool: Pool): RequestHandler {
  return async (req, res) => {
    const taskInstanceId = req.params.id;
    const body: unknown = req.body === undefined ? {} : req.body;

    if (
      typeof taskInstanceId !== 'string' ||
      !UUID_PATTERN.test(taskInstanceId)
    ) {
      return res.status(400).json({
        error: {
          code: 'INVALID_INSTANCE_ID',
          message: 'Task instance ID must be a UUID.',
        },
      });
    }

    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_BODY',
          message: 'Request body must be a JSON object.',
        },
      });
    }

    const input = body as Record<string, unknown>;
    const allowedFields = new Set(['recordedValue', 'notes']);

    if (Object.keys(input).some(key => !allowedFields.has(key))) {
      return res.status(400).json({
        error: {
          code: 'INVALID_BODY',
          message: 'Only recordedValue and notes are accepted.',
        },
      });
    }
    const recordedValue = input.recordedValue ?? null;
    const notes = input.notes ?? null;

    if (
      recordedValue !== null &&
      (typeof recordedValue !== 'number' || !Number.isFinite(recordedValue))
    ) {
      return res.status(400).json({
        error: {
          code: 'INVALID_RECORDED_VALUE',
          message: 'Recorded value must be a finite number or null.',
        },
      });
    }

    if (
      notes !== null &&
      (typeof notes !== 'string' || [...notes].length > 2000)
    ) {
      return res.status(400).json({
        error: {
          code: 'INVALID_NOTES',
          message: 'Notes must be a string of at most 2000 characters or null.',
        },
      });
    }

    try {
      const result = await withUserTransaction(
        pool,
        res.locals.actorId,
        async (db) => {
          const data = await db.query<TaskInstanceStateRow>(completeQuery, [taskInstanceId, recordedValue, notes]);
          return toCompletionResponse(data.rows[0]);
        }
      )
      return res.status(200).json(result);
    } catch (err) {
      const mapped = mapTaskWriteError(err);

      if (!mapped) {
        throw err;
      }

      return res.status(mapped.status).json({
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      });
    }
  }
}

export function createTaskReopenController(pool: Pool): RequestHandler {
  return async (req, res) => {
    const taskInstanceId = req.params.id;

    if (
      typeof taskInstanceId !== 'string' ||
      !UUID_PATTERN.test(taskInstanceId)
    ) {
      return res.status(400).json({
        error: {
          code: 'INVALID_INSTANCE_ID',
          message: 'Task instance ID must be a UUID.',
        },
      });
    }

    const body: unknown = req.body;

    if (
      body !== undefined &&
      (
        typeof body !== 'object' ||
        body === null ||
        Array.isArray(body) ||
        Object.keys(body).length > 0
      )
    ) {
      return res.status(400).json({
        error: {
          code: 'INVALID_BODY',
          message: 'Reopening accepts no body or an empty JSON object.',
        },
      });
    }

    try {
      const result = await withUserTransaction(
        pool,
        res.locals.actorId,
        async (db) => {
          const data = await db.query<TaskInstanceStateRow>(reopenQuery, [taskInstanceId]);
          return toCompletionResponse(data.rows[0]);
        }
      )
      return res.status(200).json(result);
    } catch (err) {
      const mapped = mapTaskWriteError(err);

      if (!mapped) {
        throw err;
      }

      return res.status(mapped.status).json({
        error: {
          code: mapped.code,
          message: mapped.message,
        },
      });
    }
  }
}

export function createTaskReadController(pool: Pool): RequestHandler {
  return async (req, res) => {
    const locationId = req.query.locationId;
    if (
      typeof locationId !== 'string' ||
      !UUID_PATTERN.test(locationId)
    ) {
      return res.status(400).json({
        error: {
          code: 'INVALID_LOCATION_ID',
          message: 'Location ID must be a UUID.',
        },
      });
    }

    const date = req.query.date;

    if (!isCalendarDate(date)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_DATE',
          message:
            'Date must be a valid YYYY-MM-DD calendar date between 2000 and 2199.',
        },
      });
    }

    const result = await withUserTransaction(
      pool,
      res.locals.actorId,
      async (db) => {
        const access = await db.query<{ allowed: boolean }>(
          locationAccessQuery,
          [locationId],
        );

        if (!access.rows[0].allowed) {
          return null;
        }

        const data = await db.query<TaskInstanceListRow>(
          readQuery,
          [locationId, date],
        );
        return toTaskListResponse(data.rows);
      },
    );

    if (result === null) {
      return res.status(403).json({
        error: {
          code: 'TASK_OPERATION_FORBIDDEN',
          message: 'You are not authorized to read tasks at this location.',
        },
      });
    }

    return res.status(200).json({ tasks: result });
  };
}

export function createTaskSummaryController(pool: Pool): RequestHandler {
  return async (req, res) => {
    const date = req.query.date;

    if (!isCalendarDate(date)) {
      return res.status(400).json({
        error: {
          code: 'INVALID_DATE',
          message:
            'Date must be a valid YYYY-MM-DD calendar date between 2000 and 2199.',
        },
      });
    }

    const rows = await withUserTransaction(
      pool,
      res.locals.actorId,
      async (db) => {
        const access = await db.query<{ allowed: boolean }>(reportAccessQuery);
        if (!access.rows[0].allowed) {
          return null;
        }

        const data = await db.query<TaskSummaryRow>(summaryQuery, [date]);
        return data.rows;
      },
    );

    if (rows === null) {
      return res.status(403).json({
        error: {
          code: 'REPORT_FORBIDDEN',
          message: 'You are not authorized to view the task summary.',
        },
      });
    }

    return res.status(200).json(toSummaryResponse(date, rows));
  };
}
