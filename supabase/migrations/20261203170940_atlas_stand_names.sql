begin;

-- Stand IDs match the private map data and existing hunt records.
create table public.atlas_stand_names (
    stand_id text primary key,
    name text not null check (name = btrim(name) and char_length(name) between 1 and 80)
);

alter table public.atlas_stand_names enable row level security;
revoke all on public.atlas_stand_names from anon, authenticated;
grant select, insert, update on public.atlas_stand_names to authenticated;

create policy "Camp members can read stand names"
on public.atlas_stand_names for select to authenticated
using (exists (
    select 1 from public.atlas_members
    where user_id = (select auth.uid())
));

create policy "Camp admins can add stand names"
on public.atlas_stand_names for insert to authenticated
with check (exists (
    select 1 from public.atlas_members
    where user_id = (select auth.uid()) and role = 'admin'
));

create policy "Camp admins can update stand names"
on public.atlas_stand_names for update to authenticated
using (exists (
    select 1 from public.atlas_members
    where user_id = (select auth.uid()) and role = 'admin'
))
with check (exists (
    select 1 from public.atlas_members
    where user_id = (select auth.uid()) and role = 'admin'
));

commit;
