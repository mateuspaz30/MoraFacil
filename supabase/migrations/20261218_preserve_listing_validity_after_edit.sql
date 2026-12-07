begin;

create or replace function public.set_individual_listing_validity_started_at()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  owner_type text;
begin
  select profile.tipo_usuario
  into owner_type
  from public.user_profiles as profile
  where profile.user_id = new.user_id;

  if owner_type is distinct from 'pessoa_fisica' then
    new.individual_validity_started_at := null;
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.individual_validity_started_at := case
      when new.status = 'aprovado' then now()
      else null
    end;
  elsif current_setting('app.individual_listing_reactivation', true) = 'on'
    and new.status = 'aprovado' then
    new.individual_validity_started_at := now();
  elsif new.status = 'aprovado'
    and old.individual_validity_started_at is null then
    new.individual_validity_started_at := now();
  else
    new.individual_validity_started_at := old.individual_validity_started_at;
  end if;

  return new;
end;
$$;

revoke all on function public.set_individual_listing_validity_started_at() from public, anon, authenticated;

commit;
