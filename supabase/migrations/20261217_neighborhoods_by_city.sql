alter table public.neighborhoods
  add column if not exists city text;

alter table public.listings
  drop constraint if exists listings_neighborhood_fkey;

drop index if exists public.neighborhoods_normalized_name_uidx;
alter table public.neighborhoods
  drop constraint if exists neighborhoods_pkey;

update public.listings
set city = case
  when public.normalize_neighborhood_name(coalesce(city, '')) like 'guaira%' then 'Guaíra-SP'
  when public.normalize_neighborhood_name(coalesce(city, '')) like 'ipua%' or nullif(btrim(city), '') is null then 'Ipuã-SP'
  else btrim(city)
end;

update public.neighborhoods as neighborhood
set city = case
  when exists (
    select 1
    from public.listings as listing
    where public.normalize_neighborhood_name(listing.neighborhood) = public.normalize_neighborhood_name(neighborhood.name)
      and public.normalize_neighborhood_name(listing.city) like 'ipua%'
  ) then 'Ipuã-SP'
  when exists (
    select 1
    from public.listings as listing
    where public.normalize_neighborhood_name(listing.neighborhood) = public.normalize_neighborhood_name(neighborhood.name)
      and public.normalize_neighborhood_name(listing.city) like 'guaira%'
  ) then 'Guaíra-SP'
  else 'Ipuã-SP'
end;

with neighborhood_city_pairs as (
  select
    min(neighborhood.name) as name,
    listing.city,
    bool_or(neighborhood.active) as active,
    public.normalize_neighborhood_name(neighborhood.name) as normalized_name
  from public.listings as listing
  join public.neighborhoods as neighborhood
    on public.normalize_neighborhood_name(listing.neighborhood) = public.normalize_neighborhood_name(neighborhood.name)
  group by public.normalize_neighborhood_name(neighborhood.name), listing.city
)
insert into public.neighborhoods (name, city, active)
select desired.name, desired.city, desired.active
from neighborhood_city_pairs as desired
where not exists (
  select 1
  from public.neighborhoods as existing
  where existing.city = desired.city
    and public.normalize_neighborhood_name(existing.name) = desired.normalized_name
);

update public.listings as listing
set neighborhood = neighborhood.name
from public.neighborhoods as neighborhood
where listing.city = neighborhood.city
  and public.normalize_neighborhood_name(listing.neighborhood) = public.normalize_neighborhood_name(neighborhood.name)
  and listing.neighborhood is distinct from neighborhood.name;

alter table public.neighborhoods
  alter column city set not null;

alter table public.neighborhoods
  add constraint neighborhoods_pkey primary key (city, name);

create unique index neighborhoods_normalized_name_by_city_uidx
  on public.neighborhoods (city, public.normalize_neighborhood_name(name));

alter table public.listings
  add constraint listings_neighborhood_city_fkey
  foreign key (city, neighborhood)
  references public.neighborhoods (city, name)
  on update cascade
  on delete restrict;

create or replace function public.require_active_listing_neighborhood()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and new.city is not distinct from old.city
    and new.neighborhood is not distinct from old.neighborhood then
    return new;
  end if;

  if tg_op = 'UPDATE'
    and not exists (
      select 1
      from public.neighborhoods
      where city = old.city and name = old.neighborhood
    )
    and exists (
      select 1
      from public.neighborhoods
      where city = new.city and name = new.neighborhood
    ) then
    return new;
  end if;

  if not exists (
    select 1
    from public.neighborhoods
    where city = new.city
      and name = new.neighborhood
      and active
  ) then
    raise exception 'O bairro selecionado não está cadastrado ou está inativo para esta cidade.'
      using errcode = '23514';
  end if;

  return new;
end;
$$;
