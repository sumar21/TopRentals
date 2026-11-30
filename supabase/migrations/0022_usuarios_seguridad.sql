-- 0022 — usuarios: link existing auth accounts, Admin-only user RPCs, provision_auth_user reuses existing accounts.
--
-- Context (QA 2026-11-30):
-- 1. usuarios.auth_user_id was NULL for 171 rows although 94 of them already have their auth.users account
--    (alias {usuario_app}@users.toprentals.internal, created by the migration scripts without the link).
--    provision_auth_user took its INSERT path for them and failed on users_email_partial_key
--    (Tecnoapp set-password 500, TopRentals password change of migrated users), and its Admin check
--    (auth_user_id = auth.uid()) rejected Admins that were not linked.
-- 2. usuario_crear / usuario_actualizar / usuario_eliminar are SECURITY DEFINER, executable by every
--    authenticated user and had NO authorization: any logged-in user could promote itself to Admin or
--    deactivate anyone through /rest/v1/rpc.
--
-- What this does:
--   - usuario_alias(text): the same alias the apps build (NFKD, lower, keep [a-z0-9._-]).
--   - Backfill usuarios.auth_user_id from auth.users by alias, only where it is NULL and the account is not
--     linked to another row (unique index usuarios_auth_user_id_key also guards it). Fills NULLs only.
--   - es_admin_actual(): true for the SQL Editor / service role (no JWT, auth.uid() NULL — the Tecnoapp BFF
--     uses the service role) or for an active Admin linked to the caller's auth account.
--   - provision_auth_user: authz via es_admin_actual(); when the row has no link but the alias account
--     already exists, it links it and resets the password instead of inserting a duplicate.
--   - usuario_crear / usuario_actualizar / usuario_eliminar: same bodies, now Admin-only.
--   - usuario_password_seed(id): Admin-only read of the seed, for the next step (the UsuariosPanel preview
--     will use it once the password_seed column stops being readable by every authenticated user).
-- Does not delete any row. Only fills NULL auth_user_id values.
--
-- Aplicar: correr este archivo en el SQL Editor de Supabase (proyecto TopRentals). Idempotent.

-- 1. alias helper
create or replace function public.usuario_alias(p_usuario_app text)
returns text
language sql
immutable
set search_path = public
as $$
  select regexp_replace(lower(normalize(p_usuario_app, NFKD)), '[^a-z0-9._-]', '', 'g') || '@users.toprentals.internal'
$$;

-- 2. backfill auth_user_id (NULLs only, 1:1)
update public.usuarios u
   set auth_user_id = a.id
  from auth.users a
 where u.auth_user_id is null
   and lower(a.email) = public.usuario_alias(u.usuario_app)
   and not exists (select 1 from public.usuarios x where x.auth_user_id = a.id);

-- 3. caller is Admin (or no JWT: SQL Editor / service role)
create or replace function public.es_admin_actual()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is null
      or exists (select 1 from public.usuarios
                  where auth_user_id = auth.uid() and perfil = 'Admin' and activo)
$$;
revoke all on function public.es_admin_actual() from public, anon;

-- 4. provision_auth_user: reuse the alias account when it already exists
create or replace function public.provision_auth_user(p_usuario_id bigint, p_email text, p_password text, p_usuario_app text default null)
returns uuid
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_uid uuid;
begin
  if not public.es_admin_actual() then
    raise exception 'No autorizado para provisionar cuentas.';
  end if;

  select auth_user_id into v_uid from usuarios where id = p_usuario_id;

  -- No link yet but the account exists (created by the migration scripts): link it.
  if v_uid is null then
    select a.id into v_uid from auth.users a
     where lower(a.email) = lower(p_email)
       and not exists (select 1 from usuarios x where x.auth_user_id = a.id);
    if v_uid is not null then
      update usuarios set auth_user_id = v_uid where id = p_usuario_id;
    end if;
  end if;

  if v_uid is not null then
    -- Has an account → reset email + password (direct hash, skips the GoTrue minimum).
    update auth.users
       set email = p_email,
           encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf')),
           email_confirmed_at = coalesce(email_confirmed_at, now()),
           updated_at = now()
     where id = v_uid;
    return v_uid;
  end if;

  -- New account, same shape GoTrue creates.
  v_uid := gen_random_uuid();
  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change, email_change_token_new, reauthentication_token,
    is_sso_user, is_anonymous
  ) values (
    '00000000-0000-0000-0000-000000000000', v_uid, 'authenticated', 'authenticated', p_email,
    extensions.crypt(p_password, extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('usuario_id', p_usuario_id::text, 'usuario_app', p_usuario_app, 'email_verified', true),
    now(), now(), '', '', '', '', '', false, false
  );
  insert into auth.identities (
    provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at
  ) values (
    v_uid::text, v_uid,
    jsonb_build_object('sub', v_uid::text, 'email', p_email, 'email_verified', false, 'phone_verified', false),
    'email', now(), now(), now()
  );
  update usuarios set auth_user_id = v_uid where id = p_usuario_id;
  return v_uid;
end;
$function$;

-- 5. user RPCs: Admin only (bodies unchanged)
create or replace function public.usuario_crear(p_payload jsonb)
returns bigint
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_id bigint;
begin
  if not public.es_admin_actual() then
    raise exception 'No autorizado para crear usuarios.';
  end if;
  insert into usuarios (
    nombre, apellido, concat_name, usuario_app, dni, fecha_nac, mail, num_cel,
    edificio_id, edificio_default, pais, dashboard_global, edificios_dash, perfil, validado, wapp_default, mnt_global,
    aplicacion, es_testing, activo, legacy_id_usr, updated_at
  ) values (
    p_payload->>'nombre', p_payload->>'apellido', p_payload->>'concat_name', p_payload->>'usuario_app',
    (p_payload->>'dni')::numeric, (p_payload->>'fecha_nac')::date, p_payload->>'mail', p_payload->>'num_cel',
    (p_payload->>'edificio_id')::bigint, p_payload->>'edificio_default', p_payload->>'pais',
    coalesce((p_payload->>'dashboard_global')::boolean, false), p_payload->>'edificios_dash', (p_payload->>'perfil')::perfil_usuario,
    (p_payload->>'validado')::boolean, p_payload->>'wapp_default', p_payload->>'mnt_global',
    p_payload->>'aplicacion', (p_payload->>'es_testing')::boolean, coalesce((p_payload->>'activo')::boolean, true),
    (p_payload->>'legacy_id_usr')::numeric, now()
  ) returning id into v_id;
  return v_id;
end;
$function$;

create or replace function public.usuario_actualizar(p_id bigint, p_patch jsonb)
returns bigint
language plpgsql
security definer
set search_path = public
as $function$
begin
  if not public.es_admin_actual() then
    raise exception 'No autorizado para modificar usuarios.';
  end if;
  update usuarios set
    nombre           = case when p_patch ? 'nombre'           then p_patch->>'nombre'                   else nombre end,
    apellido         = case when p_patch ? 'apellido'         then p_patch->>'apellido'                 else apellido end,
    concat_name      = case when p_patch ? 'concat_name'      then p_patch->>'concat_name'              else concat_name end,
    usuario_app      = case when p_patch ? 'usuario_app'      then p_patch->>'usuario_app'              else usuario_app end,
    dni              = case when p_patch ? 'dni'              then (p_patch->>'dni')::numeric           else dni end,
    fecha_nac        = case when p_patch ? 'fecha_nac'        then (p_patch->>'fecha_nac')::date        else fecha_nac end,
    mail             = case when p_patch ? 'mail'             then p_patch->>'mail'                     else mail end,
    num_cel          = case when p_patch ? 'num_cel'          then p_patch->>'num_cel'                  else num_cel end,
    edificio_id      = case when p_patch ? 'edificio_id'      then (p_patch->>'edificio_id')::bigint    else edificio_id end,
    edificio_default = case when p_patch ? 'edificio_default' then p_patch->>'edificio_default'         else edificio_default end,
    pais             = case when p_patch ? 'pais'             then p_patch->>'pais'                     else pais end,
    dashboard_global = case when p_patch ? 'dashboard_global' then (p_patch->>'dashboard_global')::boolean else dashboard_global end,
    edificios_dash   = case when p_patch ? 'edificios_dash'   then p_patch->>'edificios_dash'             else edificios_dash end,
    perfil           = case when p_patch ? 'perfil'           then (p_patch->>'perfil')::perfil_usuario else perfil end,
    validado         = case when p_patch ? 'validado'         then (p_patch->>'validado')::boolean      else validado end,
    wapp_default     = case when p_patch ? 'wapp_default'     then p_patch->>'wapp_default'             else wapp_default end,
    mnt_global       = case when p_patch ? 'mnt_global'       then p_patch->>'mnt_global'               else mnt_global end,
    aplicacion       = case when p_patch ? 'aplicacion'       then p_patch->>'aplicacion'               else aplicacion end,
    es_testing       = case when p_patch ? 'es_testing'       then (p_patch->>'es_testing')::boolean    else es_testing end,
    activo           = case when p_patch ? 'activo'           then (p_patch->>'activo')::boolean        else activo end,
    legacy_id_usr    = case when p_patch ? 'legacy_id_usr'    then (p_patch->>'legacy_id_usr')::numeric else legacy_id_usr end,
    updated_at       = now()
  where id = p_id;
  if not found then
    raise exception 'Usuario % no encontrado.', p_id;
  end if;
  return p_id;
end;
$function$;

create or replace function public.usuario_eliminar(p_id bigint)
returns void
language plpgsql
security definer
set search_path = public
as $function$
begin
  if not public.es_admin_actual() then
    raise exception 'No autorizado para dar de baja usuarios.';
  end if;
  update usuarios set activo = false where id = p_id;
end;
$function$;

-- 6. Admin-only read of the password seed (used by the UsuariosPanel preview in the next step)
create or replace function public.usuario_password_seed(p_id bigint)
returns text
language plpgsql
stable
security definer
set search_path = public
as $function$
begin
  if not public.es_admin_actual() then
    raise exception 'No autorizado.';
  end if;
  return (select password_seed from usuarios where id = p_id);
end;
$function$;
revoke all on function public.usuario_password_seed(bigint) from public, anon;
grant execute on function public.usuario_password_seed(bigint) to authenticated, service_role;

-- The check: no linkable account left unlinked, every Admin has a link, guards in place, anon cannot call.
do $$
declare
  v_n int;
begin
  select count(*) into v_n
    from public.usuarios u join auth.users a on lower(a.email) = public.usuario_alias(u.usuario_app)
   where u.auth_user_id is null
     and not exists (select 1 from public.usuarios x where x.auth_user_id = a.id);
  if v_n > 0 then raise exception 'usuarios: % rows still have an unlinked auth account', v_n; end if;

  select count(*) into v_n from public.usuarios where perfil = 'Admin' and activo and auth_user_id is null;
  if v_n > 0 then raise warning 'usuarios: % active Admins have no auth account (they cannot manage users until provisioned)', v_n; end if;

  select count(*) into v_n
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('usuario_crear', 'usuario_actualizar', 'usuario_eliminar', 'provision_auth_user', 'usuario_password_seed')
     and pg_get_functiondef(p.oid) like '%es_admin_actual()%';
  if v_n <> 5 then raise exception 'user RPC guards: expected 5 guarded functions, found %', v_n; end if;

  if has_function_privilege('anon', 'public.usuario_password_seed(bigint)', 'execute') then
    raise exception 'usuario_password_seed must not be executable by anon';
  end if;
end $$;
