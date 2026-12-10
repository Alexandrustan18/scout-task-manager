-- Run as supabase_admin (owner of schema net), BEFORE giving intake_writer a password.
--
-- pg_net lets SQL start HTTP requests from the database server. On this install
-- schema `net` and its functions are granted to PUBLIC, so every login role,
-- including a freshly created one with no other rights, can make the database
-- server send requests on its own network. That would undo the isolation of
-- the intake role.
--
-- This removes the PUBLIC grants and keeps the explicit grants Supabase itself
-- uses. Verified 2026-12-10: pg_net 0.14.0, no queued requests, no webhooks,
-- no triggers using it.

revoke all on schema net from public;
revoke all on all functions in schema net from public;
revoke all on all tables in schema net from public;
revoke all on all sequences in schema net from public;

grant usage on schema net to supabase_functions_admin, postgres, anon, authenticated, service_role;
grant execute on all functions in schema net to supabase_functions_admin, postgres, anon, authenticated, service_role;
