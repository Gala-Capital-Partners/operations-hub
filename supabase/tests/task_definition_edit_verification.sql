-- A brand edit takes effect on different calendar dates in these two stores.
BEGIN;
GRANT operations_hub_runtime, operations_hub_scheduler TO postgres WITH INHERIT FALSE, SET TRUE;
DO $$
DECLARE
    org uuid := gen_random_uuid();
    brand uuid := gen_random_uuid();
    east uuid := gen_random_uuid();
    west uuid := gen_random_uuid();
    admin_id uuid := gen_random_uuid();
    manager_id uuid := gen_random_uuid();
    def uuid := gen_random_uuid();
    today date := (now() AT TIME ZONE 'UTC')::date;
    days date[] := ARRAY[today-2,today-1,today,today+1,today+2,today+3];
    version text;
    done_id uuid;
    done_at timestamptz;
    revision integer;
    replaced_id uuid;
    current_id uuid;
BEGIN
    INSERT INTO public.organizations(id,name) VALUES (org,'Editing');
    INSERT INTO public.brands(id,organization_id,name,slug) VALUES (brand,org,'Editing',brand::text);
    INSERT INTO public.locations(id,brand_id,name,timezone) VALUES
        (east,brand,'East','Pacific/Kiritimati'), (west,brand,'West','Pacific/Pago_Pago');
    INSERT INTO auth.users(id) VALUES (admin_id),(manager_id);
    INSERT INTO public.users(id,organization_id,email,full_name)
        SELECT id,org,id::text || '@example.invalid','Test user'
        FROM unnest(ARRAY[admin_id,manager_id]) AS u(id);
    INSERT INTO public.user_roles(user_id,organization_id,brand_id,role_id,role_scope)
        SELECT admin_id,org,brand,id,scope FROM public.roles WHERE key='brand_admin';
    INSERT INTO public.user_locations(user_id,organization_id,brand_id,location_id,role_id)
        SELECT manager_id,org,brand,east,id FROM public.roles WHERE key='location_manager';
    INSERT INTO public.task_definitions(id,brand_id,created_by,name,description,category,start_date,recurrence_rule)
        VALUES (def,brand,admin_id,'Original','','Opening',today-4,'FREQ=DAILY');
    SET LOCAL ROLE operations_hub_scheduler;
    SELECT definition_version INTO version FROM public.scheduler_active_task_definitions() WHERE id=def;
    PERFORM public.scheduler_generate_task_instances(def,days,version);
    RESET ROLE;
    SELECT id INTO STRICT done_id FROM public.task_instances
        WHERE definition_id=def AND location_id=east AND scheduled_day=today+3;
    SET LOCAL ROLE operations_hub_runtime;
    PERFORM set_config('app.user_id',manager_id::text,true);
    SELECT completed_at INTO STRICT done_at FROM public.complete_task_instance(done_id);
    IF EXISTS (SELECT FROM public.editable_task_definitions(brand,east) WHERE id=def) THEN
        RAISE EXCEPTION 'Store manager can see a brand-wide definition in the editor';
    END IF;
    BEGIN
        PERFORM public.edit_task_definition(brand,NULL,'Updated','','Closing','FREQ=DAILY',
            today-4,NULL,'all_day','{}',NULL,NULL,NULL,NULL,def,0);
        RAISE EXCEPTION 'Store manager edited a brand-wide definition';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    PERFORM set_config('app.user_id',admin_id::text,true);
    SELECT edit_revision INTO STRICT revision FROM public.edit_task_definition(brand,NULL,'Updated',
        'Revised instructions','Closing','FREQ=DAILY',today-4,NULL,'all_day','{}',NULL,NULL,NULL,NULL,def,0);
    IF revision <> 1 THEN RAISE EXCEPTION 'Revision did not advance'; END IF;
    SET LOCAL ROLE operations_hub_scheduler;
    SELECT definition_version INTO version FROM public.scheduler_active_task_definitions() WHERE id=def;
    PERFORM public.scheduler_generate_task_instances(def,days,version);
    IF public.scheduler_generate_task_instances(def,days,version) <> 0 THEN
        RAISE EXCEPTION 'Retry created duplicate occurrences';
    END IF;
    RESET ROLE;
    IF (SELECT count(*) FROM public.task_instances WHERE definition_id=def AND cancelled_at IS NULL)
        <> 2 * cardinality(days) THEN RAISE EXCEPTION 'Missing or duplicate live slots'; END IF;
    IF EXISTS (SELECT FROM public.task_instances WHERE definition_id=def AND cancelled_at IS NULL
        AND name_snapshot IS DISTINCT FROM CASE
            WHEN scheduled_day <= (now() AT TIME ZONE timezone_snapshot)::date OR id=done_id
                THEN 'Original' ELSE 'Updated' END) THEN
        RAISE EXCEPTION 'Edit did not respect store-local cutoff or completed history';
    END IF;
    IF NOT EXISTS (SELECT FROM public.task_instances WHERE id=done_id AND completed_at=done_at)
       OR NOT EXISTS (SELECT FROM public.task_instance_events WHERE instance_id=done_id) THEN
        RAISE EXCEPTION 'Completion history changed';
    END IF;
    SELECT id INTO STRICT replaced_id FROM public.task_instances
        WHERE definition_id=def AND location_id=east AND scheduled_day=today+2 AND cancelled_at IS NOT NULL;
    SELECT id INTO STRICT current_id FROM public.task_instances
        WHERE definition_id=def AND location_id=east AND scheduled_day=today+2 AND cancelled_at IS NULL;
    SET LOCAL ROLE operations_hub_runtime;
    PERFORM set_config('app.user_id',manager_id::text,true);
    BEGIN
        PERFORM public.reopen_task_instance(done_id);
        RAISE EXCEPTION 'Reopened a future completion from an earlier revision';
    EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
    END;
    PERFORM public.complete_task_instance(current_id);
    PERFORM public.reopen_task_instance(current_id);
    BEGIN
        PERFORM public.complete_task_instance(replaced_id);
        RAISE EXCEPTION 'Completed a replaced occurrence';
    EXCEPTION WHEN object_not_in_prerequisite_state THEN
        IF SQLERRM <> 'This task was replaced or cancelled.' THEN RAISE; END IF;
    END;
    PERFORM set_config('app.user_id',admin_id::text,true);
    BEGIN
        PERFORM public.edit_task_definition(brand,NULL,'Stale','','Closing','FREQ=DAILY',
            today-4,NULL,'all_day','{}',NULL,NULL,NULL,NULL,def,0);
        RAISE EXCEPTION 'Stale update succeeded';
    EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
    END;
    PERFORM public.deactivate_task_definition(def);
    BEGIN
        PERFORM public.edit_task_definition(brand,NULL,'Inactive','','Closing','FREQ=DAILY',
            today-4,NULL,'all_day','{}',NULL,NULL,NULL,NULL,def,1);
        RAISE EXCEPTION 'Inactive update succeeded';
    EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
    END;
END;
$$;
ROLLBACK;
