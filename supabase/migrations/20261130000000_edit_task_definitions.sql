-- Store a UTC timestamp without a session-dependent text representation: the
-- generation version hashes the definition's JSON across database sessions.
ALTER TABLE public.task_definitions
    ADD COLUMN edit_revision integer NOT NULL DEFAULT 0,
    ADD COLUMN edited_at_utc timestamp;

-- Existing occurrences predate editing and belong to revision zero.
ALTER TABLE public.task_instances
    ADD COLUMN definition_revision integer NOT NULL DEFAULT 0;
GRANT INSERT (definition_revision) ON public.task_instances TO operations_hub_instance_writer;
GRANT SELECT (edit_revision) ON public.task_definitions TO operations_hub_task_writer;
ALTER POLICY task_definitions_task_writer_select ON public.task_definitions
    USING (NOT is_active OR edit_revision > 0);

-- Cancelled snapshots and their events remain history. A replacement can use
-- the same slot; a completed or otherwise live occurrence still owns its slot.
ALTER TABLE public.task_instances DROP CONSTRAINT task_instances_occurrence_unique;
CREATE UNIQUE INDEX task_instances_occurrence_unique
    ON public.task_instances (definition_id, location_id, scheduled_at)
    WHERE cancelled_at IS NULL;
DROP INDEX public.task_instances_all_day_unique;
CREATE UNIQUE INDEX task_instances_all_day_unique
    ON public.task_instances (definition_id, location_id, scheduled_day)
    WHERE is_all_day_snapshot AND cancelled_at IS NULL;

-- Reuse the existing deactivation writer for both definition lifecycle operations.
-- The runtime can execute the entry points but cannot assume this role.
GRANT UPDATE (name, description, category, recurrence_rule, start_date,
    end_date, schedule_mode, scheduled_times, due_time, numeric_unit, numeric_min,
    numeric_max, edit_revision, edited_at_utc)
ON public.task_definitions TO operations_hub_deactivation_writer;
GRANT CREATE ON SCHEMA public TO operations_hub_deactivation_writer;
GRANT operations_hub_deactivation_writer TO postgres WITH INHERIT FALSE, SET TRUE;
SET ROLE operations_hub_deactivation_writer;

CREATE FUNCTION public.editable_task_definitions(p_brand uuid, p_location uuid)
RETURNS SETOF public.task_definitions
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
    SELECT d.* FROM public.task_definitions d
    WHERE d.is_active AND d.brand_id = p_brand
      AND (d.location_id = p_location OR d.location_id IS NULL)
      AND identity_access.can_create_task_definition(d.brand_id, d.location_id)
    ORDER BY d.name, d.id;
$$;

CREATE FUNCTION public.edit_task_definition(
    p_brand uuid, p_location uuid, p_name text, p_description text, p_category text,
    p_rule text, p_start date, p_end date, p_mode text, p_times time[], p_due time,
    p_unit text, p_min numeric, p_max numeric, p_id uuid, p_revision integer
) RETURNS public.task_definitions
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
    def public.task_definitions;
    cutoff timestamptz;
BEGIN
    PERFORM identity_access.lock_assignment_organization();
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('operations-hub:task-definition:' || p_id::text, 0));
    SELECT * INTO def FROM public.task_definitions WHERE id = p_id FOR UPDATE;
    IF NOT FOUND OR NOT identity_access.can_create_task_definition(def.brand_id, def.location_id)
       OR def.brand_id IS DISTINCT FROM p_brand OR def.location_id IS DISTINCT FROM p_location THEN
        RAISE EXCEPTION 'Unauthorized definition or target' USING ERRCODE = '42501';
    END IF;
    IF NOT def.is_active OR def.edit_revision IS DISTINCT FROM p_revision THEN
        RAISE EXCEPTION 'Definition changed' USING ERRCODE = '55000';
    END IF;
    IF (def.name, def.description, def.category, def.recurrence_rule, def.start_date,
        def.end_date, def.schedule_mode, def.scheduled_times, def.due_time,
        def.numeric_unit, def.numeric_min, def.numeric_max) IS NOT DISTINCT FROM
       (p_name, p_description, p_category, p_rule, p_start, p_end, p_mode, p_times,
        p_due, p_unit, p_min, p_max) THEN
        RETURN def;
    END IF;
    cutoff := clock_timestamp();
    UPDATE public.task_definitions SET name = p_name, description = p_description,
        category = p_category, recurrence_rule = p_rule, start_date = p_start,
        end_date = p_end, schedule_mode = p_mode, scheduled_times = p_times,
        due_time = p_due, numeric_unit = p_unit, numeric_min = p_min, numeric_max = p_max,
        edit_revision = edit_revision + 1, edited_at_utc = cutoff AT TIME ZONE 'UTC'
    WHERE id = p_id RETURNING * INTO def;
    UPDATE public.task_instances SET cancelled_at = cutoff,
        cancelled_by = identity_access.current_active_user_id()
    WHERE definition_id = p_id AND completed_at IS NULL AND cancelled_at IS NULL
      AND scheduled_day > (cutoff AT TIME ZONE timezone_snapshot)::date;
    RETURN def;
END;
$$;

REVOKE ALL ON FUNCTION public.editable_task_definitions(uuid, uuid),
    public.edit_task_definition(uuid, uuid, text, text, text, text, date, date, text,
        time[], time, text, numeric, numeric, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.editable_task_definitions(uuid, uuid),
    public.edit_task_definition(uuid, uuid, text, text, text, text, date, date, text,
        time[], time, text, numeric, numeric, uuid, integer) TO operations_hub_runtime;
RESET ROLE;
REVOKE operations_hub_deactivation_writer FROM postgres;
REVOKE CREATE ON SCHEMA public FROM operations_hub_deactivation_writer;

GRANT CREATE ON SCHEMA identity_access TO operations_hub_instance_writer;
GRANT operations_hub_instance_writer TO postgres WITH INHERIT FALSE, SET TRUE;
SET ROLE operations_hub_instance_writer;

CREATE OR REPLACE FUNCTION identity_access.insert_task_occurrences(
    p_definition_id uuid,
    p_days date[],
    p_expected_version text,
    p_timezone text DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
    def public.task_definitions;
    last_day date;
    inserted integer;
BEGIN
    IF p_definition_id IS NULL OR p_days IS NULL OR p_expected_version IS NULL THEN
        RAISE EXCEPTION 'Definition, days and version are required' USING ERRCODE = '22004';
    END IF;
    -- Generation windows are short; a large array indicates a caller bug.
    IF cardinality(p_days) > 62 THEN
        RAISE EXCEPTION 'At most 62 days can be generated per call'
            USING ERRCODE = '22023';
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(p_days) AS requested(day)
               WHERE day IS NULL OR NOT isfinite(day)
                  OR day < DATE '2000-01-01' OR day > DATE '2199-12-31')
       OR (SELECT max(day) - min(day) FROM unnest(p_days) AS requested(day)) > 61 THEN
        RAISE EXCEPTION 'Days must be finite, within 2000-2199, and span at most 62 days'
            USING ERRCODE = '22023';
    END IF;

    -- Serialize with deactivation of the same definition. The scheduler holds
    -- no organization lock, so this per-definition lock is what guarantees that
    -- deactivation either sees these rows (and cancels future ones) or commits
    -- first (and this read then sees is_active = false). Advisory locks need no
    -- table privileges.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
            'operations-hub:task-definition:' || p_definition_id::text, 0
        )
    );

    -- Fresh READ COMMITTED snapshot after a possible lock wait.
    SELECT d.* INTO def
    FROM public.task_definitions AS d
    JOIN public.brands AS b ON b.id = d.brand_id
    WHERE d.id = p_definition_id AND d.is_active AND b.is_active;
    IF NOT FOUND THEN
        RETURN 0; -- Inactive definitions and brands generate nothing.
    END IF;

    -- Hash content, not JS Date precision. Exclude timestamptz serialization so
    -- the token is stable across sessions with different TimeZone settings.
    IF md5((to_jsonb(def) - 'created_at' - 'updated_at')::text)
       IS DISTINCT FROM p_expected_version THEN
        RAISE EXCEPTION 'Definition changed; reload it and recalculate occurrences'
            USING ERRCODE = '40001';
    END IF;

    -- One-off: only start_date. Recurring: start_date..end_date (open-ended
    -- when NULL). Which recurring dates match the RRULE is the caller's job.
    last_day := CASE
        WHEN def.recurrence_rule IS NULL THEN def.start_date
        ELSE coalesce(def.end_date, 'infinity'::date)
    END;

    WITH days AS (
        SELECT DISTINCT day
        FROM unnest(p_days) AS requested(day)
        WHERE day IS NOT NULL AND day >= def.start_date AND day <= last_day
    ),
    stores AS (
        -- Store-specific definitions target exactly their store; brand-wide
        -- definitions target every active store in the brand.
        SELECT l.id, l.timezone
        FROM public.locations AS l
        WHERE l.brand_id = def.brand_id AND l.is_active
          AND (def.location_id IS NULL OR l.id = def.location_id)
          AND (p_timezone IS NULL OR l.timezone = p_timezone)
    ),
    slots AS (
        SELECT NULL::time AS local_time WHERE def.schedule_mode = 'all_day'
        UNION ALL
        SELECT t FROM unnest(def.scheduled_times) AS times(t)
        WHERE def.schedule_mode = 'timed'
    )
    INSERT INTO public.task_instances (
        brand_id, location_id, definition_id, definition_revision, scheduled_day, scheduled_at,
        is_all_day_snapshot, name_snapshot, description_snapshot, category_snapshot,
        due_time_snapshot, timezone_snapshot, numeric_unit_snapshot,
        numeric_min_snapshot, numeric_max_snapshot
    )
    SELECT
        def.brand_id, s.id, def.id, def.edit_revision, d.day,
        resolved.instant,
        sl.local_time IS NULL,
        def.name, def.description, def.category, def.due_time, s.timezone,
        def.numeric_unit, def.numeric_min, def.numeric_max
    FROM days AS d
    CROSS JOIN stores AS s
    CROSS JOIN slots AS sl
    CROSS JOIN LATERAL (
        SELECT CASE WHEN sl.local_time IS NULL THEN d.day::timestamp
                    ELSE d.day + sl.local_time END AS wall_time
    ) AS local
    CROSS JOIN LATERAL (
        SELECT local.wall_time AT TIME ZONE s.timezone AS instant
    ) AS resolved
    -- Timed DST gaps: skip rather than shifting into another configured slot.
    -- Folds: use PostgreSQL's standard-time interpretation (one occurrence).
    -- All-day anchors follow the existing DB convention; skip wholly missing days.
    WHERE (resolved.instant AT TIME ZONE s.timezone)::date = d.day
      AND (sl.local_time IS NULL
           OR resolved.instant AT TIME ZONE s.timezone = local.wall_time)
    -- Idempotent: existing occurrences (either unique key) are left untouched.
      -- Even a later scheduler retry may not add revised slots to the edit day.
      AND (def.edited_at_utc IS NULL OR d.day >
           ((def.edited_at_utc AT TIME ZONE 'UTC') AT TIME ZONE s.timezone)::date)
    ON CONFLICT DO NOTHING;

    GET DIAGNOSTICS inserted = ROW_COUNT;
    RETURN inserted;
END;
$$;

RESET ROLE;
REVOKE operations_hub_instance_writer FROM postgres;
REVOKE CREATE ON SCHEMA identity_access FROM operations_hub_instance_writer;

-- Preserve the completion function and its grants when upgrading an existing database.
CREATE OR REPLACE FUNCTION identity_access.change_task_completion(
    p_instance_id uuid,
    p_complete boolean,
    p_value numeric,
    p_notes text
)
RETURNS public.task_instances
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
    target public.task_instances;
    actor uuid;
    permission text;
    clean_notes text;
    changed_at timestamptz;
BEGIN
    IF p_instance_id IS NULL OR p_complete IS NULL THEN
        RAISE EXCEPTION 'Instance and action are required'
            USING ERRCODE = '22004';
    END IF;

    -- Same lock order as identity writers: organization first, instance second.
    -- Requires READ COMMITTED and rechecks active identity after waiting.
    PERFORM identity_access.lock_assignment_organization();

    permission := CASE
        WHEN p_complete THEN 'task_instances.complete'
        ELSE 'task_instances.reopen'
    END;

    SELECT i.*
    INTO target
    FROM public.task_instances i
    WHERE i.id = p_instance_id
      AND i.location_id IN (
          SELECT location_id
          FROM identity_access.current_location_ids_with(permission)
              AS permitted(location_id)
      )
    FOR UPDATE OF i;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Task operation is not authorized'
            USING ERRCODE = '42501';
    END IF;

    -- Fresh statement snapshot after a possible row-lock wait.
    actor := identity_access.current_active_user_id();

    IF actor IS NULL OR NOT EXISTS (
        SELECT 1
        FROM identity_access.current_location_ids_with(permission)
            AS permitted(location_id)
        WHERE location_id = target.location_id
    ) THEN
        RAISE EXCEPTION 'Task operation is not authorized'
            USING ERRCODE = '42501';
    END IF;

    -- Deactivation and editing can both cancel an open occurrence.
    IF target.cancelled_at IS NOT NULL THEN
        RAISE EXCEPTION 'This task was replaced or cancelled.'
            USING ERRCODE = '55000';
    END IF;

    IF NOT p_complete
       AND target.scheduled_day > (clock_timestamp() AT TIME ZONE target.timezone_snapshot)::date
       AND EXISTS (SELECT 1 FROM public.task_definitions d
                   WHERE d.id = target.definition_id
                     AND (NOT d.is_active OR d.edit_revision <> target.definition_revision)) THEN
        RAISE EXCEPTION 'Cannot reopen a future occurrence of an inactive or superseded definition'
            USING ERRCODE = '55000';
    END IF;

    IF p_complete = (target.completed_at IS NOT NULL) THEN
        RAISE EXCEPTION 'Task is already in the requested state'
            USING ERRCODE = '55000';
    END IF;

    IF p_complete THEN
        clean_notes := CASE
            WHEN p_notes ~ '[^[:space:]]' THEN p_notes
            ELSE NULL
        END;

        IF char_length(clean_notes) > 2000 THEN
            RAISE EXCEPTION 'Notes exceed 2000 characters'
                USING ERRCODE = '22023';
        END IF;

        IF p_value IS NOT NULL AND (
            p_value IN ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric)
            OR (
                target.numeric_min_snapshot IS NOT NULL
                AND p_value < target.numeric_min_snapshot
            )
            OR (
                target.numeric_max_snapshot IS NOT NULL
                AND p_value > target.numeric_max_snapshot
            )
        ) THEN
            RAISE EXCEPTION 'Recorded value is invalid or outside the accepted bounds'
                USING ERRCODE = '22023';
        END IF;
    END IF;

    changed_at := clock_timestamp();

    UPDATE public.task_instances
    SET completed_at = CASE WHEN p_complete THEN changed_at ELSE NULL END,
        completed_by = CASE WHEN p_complete THEN actor ELSE NULL END,
        recorded_value = CASE WHEN p_complete THEN p_value ELSE NULL END,
        notes = CASE WHEN p_complete THEN clean_notes ELSE NULL END
    WHERE id = p_instance_id
    RETURNING * INTO target;

    INSERT INTO public.task_instance_events(
        instance_id,
        actor_id,
        event_type,
        occurred_at,
        recorded_value,
        notes
    )
    VALUES (
        p_instance_id,
        actor,
        CASE WHEN p_complete THEN 'completed' ELSE 'reopened' END,
        changed_at,
        target.recorded_value,
        target.notes
    );

    RETURN target;
END;
$$;
