-- Long-term activity history for NIOS Best Education.
-- Run once in Supabase Dashboard, SQL Editor, signed in as the project owner.
-- Safe to run again. It creates one new table and changes no existing data.
-- Until it is run, the website keeps working and leaves history where it is.

create table if not exists public.portal_history (
  id text primary key,
  kind text not null check (kind in ('audit', 'notifications')),
  occurred_at timestamptz,
  entry jsonb not null,
  archived_at timestamptz not null default now()
);

create index if not exists portal_history_kind_time on public.portal_history (kind, occurred_at desc);

-- Server only. Entries can be added and read, but not changed or deleted.
alter table public.portal_history enable row level security;
revoke all on table public.portal_history from public, anon, authenticated, service_role;
grant select, insert on table public.portal_history to service_role;
