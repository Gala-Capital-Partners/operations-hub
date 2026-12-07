#!/usr/bin/env python3
"""Isolated PostgreSQL concurrency/regression verification; never connects to project DB.
Requires Docker and an already-pulled Supabase PostgreSQL image (override with
--image). Uses a fresh container with no host ports or mounted project data.
Runs all migrations as non-superuser postgres, then SQL tests and concurrency
checks. Synthetic Auth schema is sufficient for these database-only tests;
this does not test Supabase Auth or the Express integration.
The disposable container is removed in finally, including on test failure.
Usage: python3 supabase/tests/location_assignment_concurrency.py
"""
import argparse
import pathlib
import subprocess
import time
import uuid

ROOT = pathlib.Path(__file__).resolve().parents[2]
p = argparse.ArgumentParser(description=__doc__)
p.add_argument('--image', default='public.ecr.aws/supabase/postgres:17.11.0.004')
args = p.parse_args()
name = 'operations-hub-write-test-' + uuid.uuid4().hex[:10]
base = ['docker', 'exec', '-i', name, 'psql', '-h', '/tmp', '-U', 'bootstrap',
        '-d', 'postgres', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1']
sessions = []
started = False

def sql(query, check=True):
    r = subprocess.run(base, input=query, text=True, capture_output=True, timeout=60)
    if check and r.returncode:
        raise RuntimeError(r.stderr + '\n' + r.stdout[-2000:])
    return r

def actor(who):
    return f"SELECT set_config('app.user_id','{ids[who]}',true);"

def set_assignment(role='employee'):
    return ("SELECT identity_access.set_location_assignment("
            f"'{ids['target']}','{ids['location']}',"
            f"(SELECT id FROM public.roles WHERE key='{role}'),gen_random_uuid());")

def lock_org():
    return ("SELECT pg_advisory_xact_lock(hashtextextended("
            f"'operations-hub:identity:{ids['org']}',0));")

def open_a(body):
    proc = subprocess.Popen(base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, bufsize=1)
    sessions.append(proc)
    proc.stdin.write('BEGIN;\n\\o /dev/null\n' + body + '\n\\o\n\\echo READY\n')
    proc.stdin.flush()
    # Bound readline using select so an SQL error cannot hang the harness.
    import select
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        ready, _, _ = select.select([proc.stdout], [], [], 0.2)
        if ready:
            line = proc.stdout.readline().strip()
            if line == 'READY':
                return proc
        if proc.poll() is not None:
            raise RuntimeError(proc.stderr.read())
    raise RuntimeError('Lock-holder session did not become ready')

def competing(body, appname):
    proc = subprocess.Popen(base, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True)
    sessions.append(proc)
    proc.stdin.write(f"SET application_name='{appname}';\nBEGIN;\n" + body + '\nCOMMIT;\n')
    proc.stdin.close()
    proc.stdin = None
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        waiting = sql("SELECT count(*) FROM pg_stat_activity WHERE "
                      f"application_name='{appname}' AND wait_event='advisory';").stdout.strip()
        if waiting == '1':
            return proc
        if proc.poll() is not None:
            raise RuntimeError('Expected advisory-lock wait: ' + proc.stderr.read())
        time.sleep(0.05)
    raise RuntimeError('Contender did not wait on advisory lock')

def finish_a(proc):
    proc.stdin.write('COMMIT;\n\\q\n')
    proc.stdin.flush()
    proc.stdin.close()
    proc.stdin = None
    out, err = proc.communicate(timeout=15)
    if proc.returncode:
        raise RuntimeError(err + out)

try:
    # No image download, external network, published ports or host bind mounts.
    subprocess.run(['docker', 'run', '--pull=never', '--rm', '-d', '--network=none',
                    '--name', name, '--user', 'postgres', '--entrypoint', '/bin/bash',
                    args.image, '-c',
                    'initdb -D /tmp/write-test-pg -U bootstrap -A trust >/tmp/init.log && '
                    'exec postgres -D /tmp/write-test-pg -k /tmp -c listen_addresses='],
                   check=True, capture_output=True, text=True, timeout=30)
    started = True
    for _ in range(100):
        if sql('SELECT 1;', check=False).returncode == 0:
            break
        time.sleep(0.1)
    else:
        raise RuntimeError('Disposable PostgreSQL did not start')

    sql("""CREATE ROLE postgres LOGIN NOSUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS;
    CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN;
    ALTER DATABASE postgres OWNER TO postgres;
    ALTER SCHEMA public OWNER TO postgres;
    CREATE SCHEMA auth AUTHORIZATION postgres;
    SET ROLE postgres;
    CREATE TABLE auth.users(id uuid PRIMARY KEY);
    RESET ROLE;
    """)
    for migration in sorted((ROOT / 'supabase/migrations').glob('*.sql')):
        command = base.copy()
        command[command.index('bootstrap')] = 'postgres'
        r = subprocess.run(command, input='BEGIN;\n' + migration.read_text() + '\nCOMMIT;',
                           text=True, capture_output=True, timeout=60)
        if r.returncode:
            raise RuntimeError(migration.name + ': ' + r.stderr)
    print('PASS: all migrations apply as non-superuser postgres', flush=True)
    for test in sorted((ROOT / 'supabase/tests').glob('*.sql')):
        # RESET ROLE inside tests must return to postgres, not bootstrap.
        command = base.copy()
        command[command.index('bootstrap')] = 'postgres'
        r = subprocess.run(command, input=test.read_text(), text=True,
                           capture_output=True, timeout=60)
        if r.returncode:
            raise RuntimeError(test.name + ': ' + r.stderr + r.stdout[-2000:])
        print('PASS: ' + test.name, flush=True)

    ids = {k: str(uuid.uuid4()) for k in ['org', 'brand', 'location', 'admin', 'manager', 'target']}
    sql(f"""INSERT INTO public.organizations(id,name) VALUES ('{ids['org']}','Concurrency');
    INSERT INTO public.brands(id,organization_id,name,slug)
      VALUES ('{ids['brand']}','{ids['org']}','Concurrency','concurrency');
    INSERT INTO public.locations(id,brand_id,name,timezone)
      VALUES ('{ids['location']}','{ids['brand']}','Concurrency','UTC');
    INSERT INTO auth.users(id) VALUES ('{ids['admin']}'),('{ids['manager']}'),('{ids['target']}');
    INSERT INTO public.users(id,organization_id,email,full_name)
      SELECT id,'{ids['org']}',id::text||'@example.invalid','Concurrency' FROM auth.users;
    INSERT INTO public.user_roles(user_id,organization_id,role_id,role_scope)
      SELECT '{ids['admin']}','{ids['org']}',id,scope FROM public.roles WHERE key='org_admin';
    INSERT INTO public.user_locations(user_id,organization_id,brand_id,location_id,role_id)
      SELECT '{ids['manager']}','{ids['org']}','{ids['brand']}','{ids['location']}',id
      FROM public.roles WHERE key='location_manager';
    """)

    # Concurrent manager generation creates exactly one occurrence.
    generator_id = str(uuid.uuid4())
    sql(f"""INSERT INTO public.task_definitions(id,brand_id,location_id,created_by,name,
        description,category,start_date) VALUES ('{generator_id}','{ids['brand']}',
        '{ids['location']}','{ids['manager']}','Generator concurrency','','Opening','2026-11-01');""")
    version = sql(f"SELECT md5((to_jsonb(d)-'created_at'-'updated_at')::text) FROM public.task_definitions d WHERE id='{generator_id}';").stdout.strip()
    generate = f"SELECT public.generate_task_instances('{generator_id}',ARRAY['2026-11-01'::date],'{version}');"
    a = open_a('SET LOCAL ROLE operations_hub_runtime;\n' + actor('manager') + generate)
    b = competing('SET LOCAL ROLE operations_hub_runtime;\n' + actor('manager') + generate,
                  'generation-duplicate')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode == 0 and '0' in out.splitlines(), (out, err)
    assert sql(f"SELECT count(*) FROM public.task_instances WHERE definition_id='{generator_id}';").stdout.strip() == '1'
    # A scheduler retry against that same occurrence must also leave it untouched.
    r = sql(f"BEGIN; SET LOCAL ROLE operations_hub_scheduler; SELECT public.scheduler_generate_task_instances('{generator_id}',ARRAY['2026-11-01'::date],'{version}'); COMMIT;")
    assert r.stdout.strip() == '0', r.stdout
    print('PASS: concurrent generation and scheduler retry preserve one occurrence', flush=True)

    # Hold the winning transaction open until its competitor waits on the advisory lock.
    for first in ('scheduler', 'deactivation'):
        definition_id = str(uuid.uuid4())
        tomorrow = "(now() AT TIME ZONE 'UTC')::date + 1"
        sql(f"""INSERT INTO public.task_definitions(id,brand_id,location_id,created_by,name,
            description,category,start_date) VALUES ('{definition_id}','{ids['brand']}',
            '{ids['location']}','{ids['manager']}','Scheduler race','','Opening',{tomorrow});""")
        token = sql(f"SELECT definition_version FROM public.scheduler_active_task_definitions() "
                    f"WHERE id='{definition_id}';").stdout.strip()
        scheduler = ("SET LOCAL ROLE operations_hub_scheduler; "
                     f"SELECT public.scheduler_generate_task_instances('{definition_id}', ARRAY[{tomorrow}], '{token}');")
        deactivate = ('SET LOCAL ROLE operations_hub_runtime; ' + actor('manager') +
                      f"SELECT cancelled_instance_count FROM public.deactivate_task_definition('{definition_id}');")
        scheduler_first = first == 'scheduler'
        a = open_a(scheduler if scheduler_first else deactivate)
        b = competing(deactivate if scheduler_first else scheduler, 'race-first-' + first)
        finish_a(a)
        out, err = b.communicate(timeout=15)
        expected_rows = '1' if scheduler_first else '0'
        assert b.returncode == 0 and out.strip().splitlines()[-1] == expected_rows, (out, err)
        counts = sql(f"SELECT count(*), count(*) FILTER (WHERE cancelled_at IS NULL) "
                     f"FROM public.task_instances WHERE definition_id='{definition_id}';")
        assert counts.stdout.strip() == expected_rows + '|0', counts.stdout
        print('PASS: ' + first + ' commits first; no future open occurrence survives', flush=True)

    # An edit replaces future open snapshots at the same slot. A scheduler
    # that was already holding the lock commits first, or gets a stale version.
    for first in ('scheduler', 'edit'):
        definition_id = str(uuid.uuid4())
        today = "(now() AT TIME ZONE 'UTC')::date"
        sql(f"""INSERT INTO public.task_definitions(id,brand_id,location_id,created_by,name,
            description,category,start_date,recurrence_rule) VALUES ('{definition_id}','{ids['brand']}',
            '{ids['location']}','{ids['manager']}','Original','','Opening',{today},'FREQ=DAILY');""")
        version_query = f"SELECT definition_version FROM public.scheduler_active_task_definitions() WHERE id='{definition_id}'"
        token = sql(version_query).stdout.strip()
        scheduler = ("SET LOCAL ROLE operations_hub_scheduler; "
                     f"SELECT public.scheduler_generate_task_instances('{definition_id}',ARRAY[{today}+1],'{token}');")
        edit = ("SET LOCAL ROLE operations_hub_runtime; " + actor('manager') +
                f"SELECT edit_revision FROM public.edit_task_definition('{ids['brand']}','{ids['location']}',"
                f"'Updated','','Opening','FREQ=DAILY',{today},NULL,'all_day','{{}}',NULL,NULL,NULL,NULL,'{definition_id}',0);")
        scheduler_first = first == 'scheduler'
        a = open_a(scheduler if scheduler_first else edit)
        b = competing(edit if scheduler_first else scheduler, 'edit-race-' + first)
        finish_a(a)
        out, err = b.communicate(timeout=15)
        if scheduler_first:
            assert b.returncode == 0, err
        else:
            assert b.returncode and 'Definition changed' in err, (out, err)
        token = sql(version_query).stdout.strip()
        generate = (f"SELECT public.scheduler_generate_task_instances('{definition_id}', "
                    f"ARRAY[{today},{today}+1],'{token}');")
        assert sql(generate).stdout.strip() == '1'
        assert sql(generate).stdout.strip() == '0'
        rows = sql(f"SELECT name_snapshot FROM public.task_instances WHERE definition_id='{definition_id}' "
                   "AND cancelled_at IS NULL;").stdout.strip()
        assert rows == 'Updated', rows
        print('PASS: ' + first + ' commits first; one revised future slot and no new slot today', flush=True)

    # Definition writers share identity locks and must recheck after waiting.
    create_definition = (
        "SELECT public.create_task_definition("
        f"'{ids['brand']}','{ids['location']}','Concurrent definition','','Opening',NULL,"
        "'2026-11-16',NULL,'all_day',ARRAY[]::time[],NULL,NULL,NULL,NULL);"
    )
    a = open_a(lock_org() + f"DELETE FROM public.user_locations WHERE user_id='{ids['manager']}';")
    b = competing('SET LOCAL ROLE operations_hub_runtime;\n' + actor('manager')
                  + create_definition, 'definition-revoked-manager')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode != 0 and 'not authorized' in err, (out, err)
    assert sql("SELECT count(*) FROM public.task_definitions WHERE name='Concurrent definition';").stdout.strip() == '0'
    sql(f"""INSERT INTO public.user_locations(user_id,organization_id,brand_id,location_id,role_id)
        SELECT '{ids['manager']}','{ids['org']}','{ids['brand']}','{ids['location']}',id
        FROM public.roles WHERE key='location_manager';""")
    print('PASS: waiting definition writer rejects revoked assignment', flush=True)

    a = open_a(lock_org() + f"UPDATE public.users SET is_active=false WHERE id='{ids['manager']}';")
    b = competing('SET LOCAL ROLE operations_hub_runtime;\n' + actor('manager')
                  + create_definition, 'definition-deactivated-manager')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode != 0 and 'Caller identity changed while waiting' in err, (out, err)
    assert sql("SELECT count(*) FROM public.task_definitions WHERE name='Concurrent definition';").stdout.strip() == '0'
    sql(f"UPDATE public.users SET is_active=true WHERE id='{ids['manager']}';")
    print('PASS: waiting definition writer rejects deactivated actor', flush=True)

    for isolation in ['REPEATABLE READ', 'SERIALIZABLE']:
        r = sql(f'BEGIN ISOLATION LEVEL {isolation}; SET LOCAL ROLE operations_hub_runtime;'
                + actor('manager') + create_definition, check=False)
        assert r.returncode != 0 and 'require READ COMMITTED' in r.stderr, r.stderr
    print('PASS: definition creation rejects unsupported isolation levels', flush=True)

    # Two simultaneous grants: second waits and sees the committed first grant.
    a = open_a('SET LOCAL ROLE operations_hub_runtime;\n' + actor('admin') + set_assignment())
    b = competing('SET LOCAL ROLE operations_hub_runtime;\n' + actor('admin') + set_assignment(), 'assignment-second-grant')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode == 0 and 'unchanged' in out, (out, err)
    assert sql(f"SELECT count(*) FROM identity_access.assignment_audit_log WHERE target_user_id='{ids['target']}';").stdout.strip() == '1'
    print('PASS: concurrent duplicate grants serialize; one assignment/audit event', flush=True)

    # Revoke authority in A; manager in B must recheck it after waiting.
    sql(f"DELETE FROM public.user_locations WHERE user_id='{ids['target']}';")
    a = open_a('SET LOCAL ROLE operations_hub_runtime;\n' + actor('admin') +
               "SELECT identity_access.revoke_location_assignment("
               f"'{ids['manager']}','{ids['location']}',gen_random_uuid());")
    b = competing('SET LOCAL ROLE operations_hub_runtime;\n' + actor('manager') + set_assignment(), 'assignment-revoked-manager')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode != 0 and 'Assignment change is not authorized' in err, (out, err)
    assert sql(f"SELECT count(*) FROM public.user_locations WHERE user_id='{ids['target']}';").stdout.strip() == '0'
    print('PASS: waiting writer rechecks revoked management authority', flush=True)

    # Simulate a future deactivation writer following the same lock convention.
    a = open_a(lock_org() + f"UPDATE public.users SET is_active=false WHERE id='{ids['admin']}';")
    b = competing('SET LOCAL ROLE operations_hub_runtime;\n' + actor('admin') + set_assignment(), 'assignment-deactivated-admin')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode != 0 and 'Caller identity changed while waiting' in err, (out, err)
    print('PASS: waiting writer rejects caller deactivation', flush=True)

    sql(f"UPDATE public.users SET is_active=true WHERE id='{ids['admin']}';")
    for isolation in ['REPEATABLE READ', 'SERIALIZABLE']:
        r = sql(f'BEGIN ISOLATION LEVEL {isolation}; SET LOCAL ROLE operations_hub_runtime;'
                + actor('admin') + set_assignment(), check=False)
        assert r.returncode != 0 and 'require READ COMMITTED' in r.stderr, r.stderr
    print('PASS: unsupported isolation levels rejected', flush=True)
    # Organization/brand entry points share the lock with location writes.
    def user_role_call(operation, target, role, brand):
        brand_sql = "NULL" if brand is None else "'" + ids[brand] + "'"
        return (f"SELECT identity_access.{operation}_user_role("
                f"'{ids[target]}',(SELECT id FROM public.roles WHERE key='{role}'),"
                f"{brand_sql},gen_random_uuid());")

    for role, brand in [('org_admin', None), ('brand_admin', 'brand')]:
        body = ('SET LOCAL ROLE operations_hub_runtime;\n' + actor('admin')
                + user_role_call('grant', 'target', role, brand))
        a = open_a(body)
        b = competing(body, 'duplicate-' + role)
        finish_a(a)
        out, err = b.communicate(timeout=15)
        assert b.returncode == 0 and 'unchanged' in out, (out, err)
        scope = 'organization' if brand is None else 'brand'
        assert sql(f"SELECT count(*) FROM public.user_roles WHERE user_id='{ids['target']}' "
                   f"AND role_scope='{scope}';").stdout.strip() == '1'
        assert sql(f"SELECT count(*) FROM identity_access.assignment_audit_log "
                   f"WHERE target_user_id='{ids['target']}' AND assignment_scope='{scope}' "
                   "AND action='grant';").stdout.strip() == '1'
        print('PASS: concurrent ' + role + ' grants create one assignment/audit event', flush=True)
        sql('BEGIN; SET LOCAL ROLE operations_hub_runtime;' + actor('admin')
            + user_role_call('revoke', 'target', role, brand) + 'COMMIT;')

    # Real role-revocation functions must invalidate waiting writers, including
    # location writes whose authority came from a brand assignment.
    for role, brand in [('org_admin', None), ('brand_admin', 'brand')]:
        sql('BEGIN; SET LOCAL ROLE operations_hub_runtime;' + actor('admin')
            + user_role_call('grant', 'manager', role, brand) + 'COMMIT;')
        a = open_a('SET LOCAL ROLE operations_hub_runtime;' + actor('admin')
                   + user_role_call('revoke', 'manager', role, brand))
        waiting_write = (user_role_call('grant', 'target', 'brand_admin', 'brand')
                         if role == 'org_admin' else set_assignment())
        audit_before = sql('SELECT count(*) FROM identity_access.assignment_audit_log;').stdout.strip()
        b = competing('SET LOCAL ROLE operations_hub_runtime;' + actor('manager')
                      + waiting_write, 'revoked-' + role)
        finish_a(a)
        out, err = b.communicate(timeout=15)
        assert b.returncode != 0 and 'Assignment change is not authorized' in err, (out, err)
        assert sql(f"SELECT count(*) FROM public.user_roles WHERE user_id='{ids['target']}';").stdout.strip() == '0'
        assert sql(f"SELECT count(*) FROM public.user_locations WHERE user_id='{ids['target']}';").stdout.strip() == '0'
        # Only session A's committed revoke adds an event; denied B adds none.
        assert int(sql('SELECT count(*) FROM identity_access.assignment_audit_log;').stdout.strip()) == int(audit_before) + 1
        print('PASS: revoked ' + role + ' authority blocks waiting writer', flush=True)

    for isolation in ['REPEATABLE READ', 'SERIALIZABLE']:
        for operation in ['grant', 'revoke']:
            r = sql(f'BEGIN ISOLATION LEVEL {isolation}; SET LOCAL ROLE operations_hub_runtime;'
                    + actor('admin') + user_role_call(operation, 'target', 'org_admin', None), check=False)
            assert r.returncode != 0 and 'require READ COMMITTED' in r.stderr, r.stderr
    print('PASS: organization/brand writes reject unsupported isolation levels', flush=True)

    # Task writes share the identity lock and enforce one state transition/event.
    definition, instance = str(uuid.uuid4()), str(uuid.uuid4())
    sql(f"""BEGIN; SET LOCAL ROLE postgres;
    INSERT INTO public.user_locations(user_id,organization_id,brand_id,location_id,role_id)
      SELECT '{ids['target']}','{ids['org']}','{ids['brand']}','{ids['location']}',id
      FROM public.roles WHERE key='employee'
      ON CONFLICT(user_id,location_id) DO UPDATE SET role_id=excluded.role_id;
    INSERT INTO public.user_locations(user_id,organization_id,brand_id,location_id,role_id)
      SELECT '{ids['manager']}','{ids['org']}','{ids['brand']}','{ids['location']}',id
      FROM public.roles WHERE key='location_manager'
      ON CONFLICT(user_id,location_id) DO UPDATE SET role_id=excluded.role_id;
    INSERT INTO public.task_definitions(id,brand_id,created_by,name,description,category,start_date)
      VALUES('{definition}','{ids['brand']}','{ids['admin']}','Concurrency','','Opening','2026-11-01');
    INSERT INTO public.task_instances(id,brand_id,location_id,definition_id,scheduled_day,scheduled_at,is_all_day_snapshot,
        name_snapshot,description_snapshot,category_snapshot,timezone_snapshot)
      VALUES('{instance}','{ids['brand']}','{ids['location']}','{definition}','2026-11-01','2026-11-01T00:00:00Z',true,'Concurrency','','Opening','UTC');
    COMMIT;""")
    def task_call(who, operation):
        return ('SET LOCAL ROLE operations_hub_runtime;' + actor(who)
                + f"SELECT public.{operation}_task_instance('{instance}');")
    for operation, who, count in [('complete', 'target', 1), ('reopen', 'manager', 2)]:
        body = task_call(who, operation)
        a = open_a(body)
        b = competing(body, 'task-duplicate-' + operation)
        finish_a(a)
        out, err = b.communicate(timeout=15)
        assert b.returncode != 0 and 'already in the requested state' in err, (out, err)
        assert sql(f"SELECT count(*) FROM public.task_instance_events WHERE instance_id='{instance}';").stdout.strip() == str(count)
        print('PASS: concurrent task ' + operation + ' produces one transition/event', flush=True)
    # The real assignment revoker holds the same organization lock.
    a = open_a('SET LOCAL ROLE operations_hub_runtime;' + actor('admin')
               + f"SELECT identity_access.revoke_location_assignment('{ids['target']}','{ids['location']}',gen_random_uuid());")
    b = competing(task_call('target', 'complete'), 'task-revoked-permission')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode != 0 and 'not authorized' in err, (out, err)
    assert sql(f"SELECT count(*) FROM public.task_instance_events WHERE instance_id='{instance}';").stdout.strip() == '2'
    print('PASS: waiting completion rechecks revoked assignment', flush=True)
    # Administrative deactivation must also be seen after the wait.
    a = open_a(lock_org() + f"UPDATE public.users SET is_active=false WHERE id='{ids['manager']}';")
    b = competing(task_call('manager', 'complete'), 'task-inactive-actor')
    finish_a(a)
    out, err = b.communicate(timeout=15)
    assert b.returncode != 0 and 'identity changed' in err, (out, err)
    assert sql(f"SELECT count(*) FROM public.task_instance_events WHERE instance_id='{instance}';").stdout.strip() == '2'
    print('PASS: waiting completion rejects deactivated actor', flush=True)
    for isolation in ['REPEATABLE READ', 'SERIALIZABLE']:
        for operation in ['complete','reopen']:
            r = sql(f'BEGIN ISOLATION LEVEL {isolation};' + task_call('manager', operation), check=False)
            assert r.returncode != 0 and 'require READ COMMITTED' in r.stderr, r.stderr
    print('PASS: task writes reject unsupported isolation levels', flush=True)

finally:
    for proc in sessions:
        if proc.poll() is None:
            proc.kill()
        proc.communicate(timeout=5)
    if started:
        subprocess.run(['docker', 'rm', '-f', name], check=True, capture_output=True, timeout=30)
        print('Disposable database removed; project database untouched.', flush=True)
