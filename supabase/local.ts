// Shared by the database tests and the local test backend (dev/fake-backend.ts).

/** Stand-ins for what Supabase provides around our schema: its roles, auth.users and auth.uid(). */
export const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create role supabase_auth_admin nologin;
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role, supabase_auth_admin;
  grant select, insert on auth.users to supabase_auth_admin;
`;

/** Every migration, oldest first. */
export const MIGRATIONS = Object.entries(import.meta.glob('./migrations/*.sql', { query: '?raw', import: 'default', eager: true }))
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([, sql]) => sql as string);
