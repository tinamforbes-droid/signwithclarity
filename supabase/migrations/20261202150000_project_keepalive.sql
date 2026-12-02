-- One private row a scheduled check can update.
-- The row holds a number and a time. It holds no account, no email,
-- and no document. Customer rows are left as they are.
--
-- Run this once in the Supabase SQL editor. It is safe to run again.

create table if not exists public.project_keepalive (
  id integer primary key,
  touched_at timestamptz not null default now()
);

comment on table public.project_keepalive is
  'One clock row so the free project counts as in use. No customer information.';

comment on column public.project_keepalive.touched_at is
  'When the scheduled check last saved this row.';

alter table public.project_keepalive enable row level security;

alter table public.project_keepalive drop constraint if exists project_keepalive_one_row;
alter table public.project_keepalive
  add constraint project_keepalive_one_row check (id = 1);

revoke all on table public.project_keepalive from public, anon, authenticated;
grant all on table public.project_keepalive to service_role;

insert into public.project_keepalive (id, touched_at)
values (1, now())
on conflict (id) do nothing;

-- Ask the database API to notice the new table right away.
notify pgrst, 'reload schema';
