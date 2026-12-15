-- 0023 — Cierra la lectura de usuarios.password_seed (contraseña real en texto plano).
--
-- Contexto: password_seed (0012) guarda la contraseña real de cada usuario. Con GRANT SELECT de tabla
-- completa, CUALQUIER usuario autenticado podía leer la de todos (PostgREST: select=password_seed). El
-- commit 9aa2b80 ya dejó de pedirla (USUARIO_COLS sin password_seed) y el panel Admin la lee por la RPC
-- DEFINER Admin-only usuario_password_seed (0022). Esta migración revoca el acceso a nivel DB.
--
-- Qué hace:
--   1) REVOKE SELECT sobre public.usuarios a anon y authenticated (tabla y columnas).
--   2) GRANT SELECT por columna a authenticated sobre TODAS las columnas salvo password_seed (lista
--      armada desde information_schema al correr, así toma también columnas agregadas por fuera del
--      repo como `cumple`). anon no recupera nada: no necesita leer usuarios (sin sesión no hay lectura).
--   3) Saca `usuarios` de la publicación supabase_realtime: Realtime emite la fila completa del WAL y NO
--      respeta los grants por columna, o sea que seguiría filtrando password_seed por el canal.
--      Consecuencia: el panel Usuarios ya no se refresca solo ante cambios de OTRO admin (sí tras sus
--      propias acciones, que llaman load()).
--
-- Verificado: la vista "00.Usuarios" (security_invoker) y el resto de las vistas NO referencian
-- password_seed; las RPC (DEFINER, owner postgres) no se ven afectadas; el front pide columnas explícitas.
-- Ojo: un `select *` / `.select()` sobre usuarios con rol authenticated ahora falla (permission denied).
-- Una columna NUEVA de usuarios hay que grantearla a authenticated a mano (GRANT SELECT (col) ...).
--
-- Aplicar en un momento tranquilo (SQL Editor de Supabase): pestañas con un bundle viejo que haga
-- select('*') sobre usuarios van a fallar hasta recargar. DESPUÉS: rotar las contraseñas de los usuarios
-- (estuvieron expuestas a cualquier usuario logueado), en especial las de Admin.
--
-- Idempotente.

DO $$
DECLARE
  cols text;
BEGIN
  REVOKE SELECT ON public.usuarios FROM anon, authenticated;

  SELECT string_agg(quote_ident(column_name), ', ' ORDER BY ordinal_position)
    INTO cols
    FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'usuarios' AND column_name <> 'password_seed';

  EXECUTE format('GRANT SELECT (%s) ON public.usuarios TO authenticated', cols);

  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'usuarios'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.usuarios;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
