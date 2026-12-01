create table if not exists public.user_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  tipo_usuario text not null check (tipo_usuario in ('pessoa_fisica', 'corretor', 'imobiliaria')),
  nome_completo text,
  cpf text check (cpf is null or cpf ~ '^[0-9]{11}$'),
  creci text,
  telefone text,
  nome_imobiliaria text,
  cnpj text check (cnpj is null or cnpj ~ '^[0-9]{14}$'),
  nome_responsavel text,
  public_slug text,
  public_city text,
  public_description text,
  public_logo_url text,
  public_cover_url text,
  public_display_name text,
  public_slogan text,
  public_phone text,
  public_whatsapp text,
  public_instagram text,
  public_facebook text,
  public_website text,
  public_business_hours text,
  created_at timestamptz not null default now()
);

create or replace function public.set_company_public_slug()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  base_slug text;
  public_name text;
begin
  if new.tipo_usuario in ('corretor', 'imobiliaria') then
    public_name := case
      when new.tipo_usuario = 'imobiliaria' then coalesce(new.nome_imobiliaria, '')
      else coalesce(new.nome_completo, '')
    end;
    base_slug := regexp_replace(
      translate(
        lower(btrim(public_name)),
        'áàâãäåéèêëíìîïóòôõöúùûüçñýÿ',
        'aaaaaaeeeeiiiiooooouuuucnyy'
      ),
      '[^a-z0-9]+',
      '-',
      'g'
    );
    base_slug := trim(both '-' from base_slug);
    if base_slug = '' then
      base_slug := case when new.tipo_usuario = 'imobiliaria' then 'imobiliaria' else 'corretor' end;
    end if;
    new.public_slug := base_slug || '-' || substr(replace(new.user_id::text, '-', ''), 1, 12);
  else
    new.public_slug := null;
  end if;

  return new;
end;
$$;

revoke all on function public.set_company_public_slug() from public, anon, authenticated;

drop trigger if exists user_profiles_set_company_public_slug on public.user_profiles;
create trigger user_profiles_set_company_public_slug
before insert or update on public.user_profiles
for each row execute function public.set_company_public_slug();

update public.user_profiles
set public_slug = (
  coalesce(
    nullif(
      trim(both '-' from regexp_replace(
        translate(
          lower(btrim(case when tipo_usuario = 'imobiliaria' then coalesce(nome_imobiliaria, '') else coalesce(nome_completo, '') end)),
          'áàâãäåéèêëíìîïóòôõöúùûüçñýÿ',
          'aaaaaaeeeeiiiiooooouuuucnyy'
        ),
        '[^a-z0-9]+',
        '-',
        'g'
      )),
      ''
    ),
    case when tipo_usuario = 'imobiliaria' then 'imobiliaria' else 'corretor' end
  )
  || '-'
  || substr(replace(user_id::text, '-', ''), 1, 12)
)
where tipo_usuario in ('corretor', 'imobiliaria');

drop index if exists public.user_profiles_public_slug_uidx;
create unique index if not exists user_profiles_public_slug_uidx
  on public.user_profiles (public_slug)
  where tipo_usuario in ('corretor', 'imobiliaria');

create unique index if not exists user_profiles_cpf_uidx
  on public.user_profiles (cpf)
  where cpf is not null;

create unique index if not exists user_profiles_cnpj_uidx
  on public.user_profiles (cnpj)
  where cnpj is not null;

create unique index if not exists user_profiles_creci_uidx
  on public.user_profiles (
    upper(regexp_replace(btrim(creci), '[[:space:]]+', ' ', 'g'))
  )
  where creci is not null;

alter table public.user_profiles enable row level security;

grant select on public.user_profiles to authenticated;
revoke update on table public.user_profiles from public, anon, authenticated;
revoke update (
  user_id,
  tipo_usuario,
  nome_completo,
  cpf,
  creci,
  telefone,
  nome_imobiliaria,
  cnpj,
  nome_responsavel
)
on public.user_profiles from public, anon, authenticated;
grant update (
  nome_completo,
  telefone,
  nome_responsavel,
  public_city,
  public_description,
  public_logo_url,
  public_cover_url,
  public_display_name,
  public_slogan,
  public_phone,
  public_whatsapp,
  public_instagram,
  public_facebook,
  public_website,
  public_business_hours
)
  on public.user_profiles to authenticated;

drop policy if exists "Users can view their own profile" on public.user_profiles;
create policy "Users can view their own profile"
on public.user_profiles for select
to authenticated
using (auth.uid() = user_id);

drop policy if exists "Users can update their own profile" on public.user_profiles;
create policy "Users can update their own profile"
on public.user_profiles for update
to authenticated
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create or replace function public.prevent_user_profile_identity_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.user_id is distinct from old.user_id
    or new.tipo_usuario is distinct from old.tipo_usuario
    or new.cpf is distinct from old.cpf
    or new.creci is distinct from old.creci
    or new.cnpj is distinct from old.cnpj then
    raise exception 'Os identificadores e o tipo de conta não podem ser alterados.'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke all on function public.prevent_user_profile_identity_change() from public, anon, authenticated;

drop trigger if exists user_profiles_prevent_identity_change on public.user_profiles;
create trigger user_profiles_prevent_identity_change
before update on public.user_profiles
for each row execute function public.prevent_user_profile_identity_change();

create or replace function public.prevent_individual_public_profile_data()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  if new.tipo_usuario = 'pessoa_fisica' then
    if tg_op = 'INSERT' then
      if new.public_display_name is not null
        or new.public_slogan is not null
        or new.public_city is not null
        or new.public_description is not null
        or new.public_logo_url is not null
        or new.public_cover_url is not null
        or new.public_phone is not null
        or new.public_whatsapp is not null
        or new.public_instagram is not null
        or new.public_facebook is not null
        or new.public_website is not null
        or new.public_business_hours is not null then
        raise exception 'Contas pessoa física não podem configurar um perfil público profissional.'
          using errcode = '23514';
      end if;
    elsif row(
      new.public_display_name,
      new.public_slogan,
      new.public_city,
      new.public_description,
      new.public_logo_url,
      new.public_cover_url,
      new.public_phone,
      new.public_whatsapp,
      new.public_instagram,
      new.public_facebook,
      new.public_website,
      new.public_business_hours
    ) is distinct from row(
      old.public_display_name,
      old.public_slogan,
      old.public_city,
      old.public_description,
      old.public_logo_url,
      old.public_cover_url,
      old.public_phone,
      old.public_whatsapp,
      old.public_instagram,
      old.public_facebook,
      old.public_website,
      old.public_business_hours
    ) then
      raise exception 'Contas pessoa física não podem configurar um perfil público profissional.'
        using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.prevent_individual_public_profile_data() from public, anon, authenticated;

drop trigger if exists user_profiles_prevent_individual_public_data on public.user_profiles;
create trigger user_profiles_prevent_individual_public_data
before insert or update on public.user_profiles
for each row execute function public.prevent_individual_public_profile_data();

create or replace function public.prevent_auth_user_email_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
begin
  if new.email is distinct from old.email then
    raise exception 'O e-mail da conta não pode ser alterado.'
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke all on function public.prevent_auth_user_email_change() from public, anon, authenticated;

drop trigger if exists auth_users_prevent_email_change on auth.users;
create trigger auth_users_prevent_email_change
before update of email on auth.users
for each row execute function public.prevent_auth_user_email_change();

create or replace function public.is_valid_cpf(value text)
returns boolean
language plpgsql
immutable
strict
parallel safe
set search_path = pg_catalog
as $$
declare
  digits text := regexp_replace(value, '[^0-9]', '', 'g');
  total integer;
  expected_digit integer;
  i integer;
begin
  if length(digits) <> 11 or digits = repeat(substr(digits, 1, 1), 11) then
    return false;
  end if;

  total := 0;
  for i in 1..9 loop
    total := total + substr(digits, i, 1)::integer * (11 - i);
  end loop;
  expected_digit := mod(total * 10, 11);
  if expected_digit = 10 then expected_digit := 0; end if;
  if expected_digit <> substr(digits, 10, 1)::integer then
    return false;
  end if;

  total := 0;
  for i in 1..10 loop
    total := total + substr(digits, i, 1)::integer * (12 - i);
  end loop;
  expected_digit := mod(total * 10, 11);
  if expected_digit = 10 then expected_digit := 0; end if;

  return expected_digit = substr(digits, 11, 1)::integer;
end;
$$;

create or replace function public.is_valid_cnpj(value text)
returns boolean
language plpgsql
immutable
strict
parallel safe
set search_path = pg_catalog
as $$
declare
  digits text := regexp_replace(value, '[^0-9]', '', 'g');
  first_weights integer[] := array[5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  second_weights integer[] := array[6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
  total integer;
  expected_digit integer;
  i integer;
begin
  if length(digits) <> 14 or digits = repeat(substr(digits, 1, 1), 14) then
    return false;
  end if;

  total := 0;
  for i in 1..12 loop
    total := total + substr(digits, i, 1)::integer * first_weights[i];
  end loop;
  expected_digit := case when mod(total, 11) < 2 then 0 else 11 - mod(total, 11) end;
  if expected_digit <> substr(digits, 13, 1)::integer then
    return false;
  end if;

  total := 0;
  for i in 1..13 loop
    total := total + substr(digits, i, 1)::integer * second_weights[i];
  end loop;
  expected_digit := case when mod(total, 11) < 2 then 0 else 11 - mod(total, 11) end;

  return expected_digit = substr(digits, 14, 1)::integer;
end;
$$;

revoke all on function public.is_valid_cpf(text) from public, anon, authenticated;
revoke all on function public.is_valid_cnpj(text) from public, anon, authenticated;

create or replace function public.create_user_profile()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  metadata jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
  user_type text := metadata ->> 'tipo_usuario';
  cpf_value text := nullif(regexp_replace(coalesce(metadata ->> 'cpf', ''), '[^0-9]', '', 'g'), '');
  cnpj_value text := nullif(regexp_replace(coalesce(metadata ->> 'cnpj', ''), '[^0-9]', '', 'g'), '');
  creci_value text := nullif(upper(btrim(metadata ->> 'creci')), '');
begin
  if user_type is null or user_type not in ('pessoa_fisica', 'corretor', 'imobiliaria') then
    raise exception 'Selecione um perfil de usuário válido.' using errcode = '23514';
  end if;

  if nullif(btrim(metadata ->> 'telefone'), '') is null then
    raise exception 'Informe um telefone.' using errcode = '23514';
  end if;

  if user_type in ('pessoa_fisica', 'corretor') then
    if nullif(btrim(metadata ->> 'full_name'), '') is null then
      raise exception 'Informe seu nome completo.' using errcode = '23514';
    end if;
    if cpf_value is null or not public.is_valid_cpf(cpf_value) then
      raise exception 'Informe um CPF válido.' using errcode = '23514';
    end if;
  end if;

  if user_type = 'corretor' and (
    creci_value is null
    or creci_value !~ '^([0-9]{6}(-[A-Z])?|CRECI/[A-Z]{2}[[:space:]]+[0-9]{6})$'
  ) then
    raise exception 'Informe um CRECI válido.' using errcode = '23514';
  end if;

  if user_type = 'imobiliaria' then
    if nullif(btrim(metadata ->> 'nome_imobiliaria'), '') is null
      or nullif(btrim(metadata ->> 'nome_responsavel'), '') is null then
      raise exception 'Informe o nome da imobiliária e do responsável.' using errcode = '23514';
    end if;
    if cnpj_value is null or not public.is_valid_cnpj(cnpj_value) then
      raise exception 'Informe um CNPJ válido.' using errcode = '23514';
    end if;
  end if;

  insert into public.user_profiles (
    user_id,
    tipo_usuario,
    nome_completo,
    cpf,
    creci,
    telefone,
    nome_imobiliaria,
    cnpj,
    nome_responsavel
  )
  values (
    new.id,
    user_type,
    nullif(btrim(metadata ->> 'full_name'), ''),
    case when user_type in ('pessoa_fisica', 'corretor') then cpf_value end,
    case when user_type = 'corretor' then creci_value end,
    nullif(btrim(metadata ->> 'telefone'), ''),
    nullif(btrim(metadata ->> 'nome_imobiliaria'), ''),
    case when user_type = 'imobiliaria' then cnpj_value end,
    nullif(btrim(metadata ->> 'nome_responsavel'), '')
  );

  return new;
end;
$$;

revoke all on function public.create_user_profile() from public, anon, authenticated;

drop function if exists public.get_public_company_profile(text);
create or replace function public.get_public_company_profile(target_slug text)
returns table (
  user_id uuid,
  slug text,
  account_type text,
  company_name text,
  city text,
  description text,
  logo_url text,
  cover_url text,
  phone text,
  whatsapp text,
  slogan text,
  instagram text,
  facebook text,
  website text,
  business_hours text
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    profile.user_id,
    profile.public_slug,
    profile.tipo_usuario,
    coalesce(
      nullif(btrim(profile.public_display_name), ''),
      case when profile.tipo_usuario = 'imobiliaria' then profile.nome_imobiliaria else profile.nome_completo end
    ),
    profile.public_city,
    profile.public_description,
    profile.public_logo_url,
    profile.public_cover_url,
    coalesce(nullif(profile.public_phone, ''), profile.telefone),
    coalesce(nullif(profile.public_whatsapp, ''), nullif(profile.public_phone, ''), profile.telefone),
    profile.public_slogan,
    profile.public_instagram,
    profile.public_facebook,
    profile.public_website,
    profile.public_business_hours
  from public.user_profiles as profile
  where profile.tipo_usuario in ('corretor', 'imobiliaria')
    and profile.public_slug = target_slug;
$$;

revoke all on function public.get_public_company_profile(text) from public;
grant execute on function public.get_public_company_profile(text) to anon, authenticated;

drop function if exists public.get_public_listing_advertiser(uuid);
create function public.get_public_listing_advertiser(target_user_id uuid)
returns table (
  slug text,
  account_type text,
  display_name text,
  logo_url text,
  avatar_url text
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    case when profile.tipo_usuario in ('corretor', 'imobiliaria') then profile.public_slug end,
    profile.tipo_usuario,
    case when profile.tipo_usuario in ('corretor', 'imobiliaria') then
      coalesce(
        nullif(btrim(profile.public_display_name), ''),
        case when profile.tipo_usuario = 'imobiliaria' then profile.nome_imobiliaria else profile.nome_completo end
      )
    end,
    case when profile.tipo_usuario in ('corretor', 'imobiliaria') then profile.public_logo_url end,
    case when profile.tipo_usuario = 'pessoa_fisica'
      and coalesce(
        nullif(btrim(auth_user.raw_user_meta_data ->> 'avatar_url'), ''),
        nullif(btrim(auth_user.raw_user_meta_data ->> 'picture'), '')
      ) ~* '^https?://' then coalesce(
        nullif(btrim(auth_user.raw_user_meta_data ->> 'avatar_url'), ''),
        nullif(btrim(auth_user.raw_user_meta_data ->> 'picture'), '')
      )
    end
  from public.user_profiles as profile
  left join auth.users as auth_user on auth_user.id = profile.user_id
  where profile.user_id = target_user_id
    and (
      (
        profile.tipo_usuario in ('corretor', 'imobiliaria')
        and nullif(btrim(profile.public_slug), '') is not null
        and nullif(btrim(coalesce(
          nullif(btrim(profile.public_display_name), ''),
          case when profile.tipo_usuario = 'imobiliaria' then profile.nome_imobiliaria else profile.nome_completo end
        )), '') is not null
      )
      or profile.tipo_usuario = 'pessoa_fisica'
    )
    and exists (
      select 1
      from public.listings as listing
      where listing.user_id = profile.user_id
        and listing.status = 'aprovado'
    );
$$;

revoke all on function public.get_public_listing_advertiser(uuid) from public;
grant execute on function public.get_public_listing_advertiser(uuid) to anon, authenticated;

insert into public.user_profiles (
  user_id,
  tipo_usuario,
  nome_completo,
  cpf,
  creci,
  telefone,
  nome_imobiliaria,
  cnpj,
  nome_responsavel
)
select
  users.id,
  case
    when users.raw_user_meta_data ->> 'tipo_usuario' in ('pessoa_fisica', 'corretor', 'imobiliaria')
      then users.raw_user_meta_data ->> 'tipo_usuario'
    else 'pessoa_fisica'
  end,
  nullif(btrim(users.raw_user_meta_data ->> 'full_name'), ''),
  case
    when length(regexp_replace(coalesce(users.raw_user_meta_data ->> 'cpf', ''), '[^0-9]', '', 'g')) = 11
      then regexp_replace(users.raw_user_meta_data ->> 'cpf', '[^0-9]', '', 'g')
  end,
  nullif(upper(btrim(users.raw_user_meta_data ->> 'creci')), ''),
  nullif(btrim(users.raw_user_meta_data ->> 'telefone'), ''),
  nullif(btrim(users.raw_user_meta_data ->> 'nome_imobiliaria'), ''),
  case
    when length(regexp_replace(coalesce(users.raw_user_meta_data ->> 'cnpj', ''), '[^0-9]', '', 'g')) = 14
      then regexp_replace(users.raw_user_meta_data ->> 'cnpj', '[^0-9]', '', 'g')
  end,
  nullif(btrim(users.raw_user_meta_data ->> 'nome_responsavel'), '')
from auth.users as users
on conflict (user_id) do nothing;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
after insert on auth.users
for each row execute function public.create_user_profile();

create table if not exists public.neighborhoods (
  name text not null check (name = btrim(name) and char_length(name) > 0),
  city text not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  primary key (city, name)
);

create or replace function public.normalize_neighborhood_name(value text)
returns text
language sql
immutable
strict
parallel safe
set search_path = pg_catalog
as $$
  select translate(
    lower(regexp_replace(btrim(value), '[[:space:]]+', ' ', 'g')),
    'áàâãäåéèêëíìîïóòôõöúùûüçñýÿ',
    'aaaaaaeeeeiiiiooooouuuucnyy'
  );
$$;

create unique index if not exists neighborhoods_normalized_name_by_city_uidx
  on public.neighborhoods (city, public.normalize_neighborhood_name(name));

insert into public.neighborhoods (name, city)
values
  ('Centro', 'Ipuã-SP'),
  ('Jardim das Flores', 'Ipuã-SP'),
  ('Jardim Primavera', 'Ipuã-SP'),
  ('Residencial Santana', 'Ipuã-SP'),
  ('Vila Nova', 'Ipuã-SP'),
  ('Zona Norte', 'Ipuã-SP')
on conflict do nothing;

create table public.listings (
  id bigint generated by default as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  type text not null check (type in ('venda', 'aluguel', 'terreno', 'ponto_comercial')),
  property_category text not null default 'casa' check (property_category in ('casa', 'apartamento', 'chacara', 'terreno', 'ponto_comercial')),
  purpose text not null default 'venda' check (purpose in ('venda', 'aluguel')),
  status text not null default 'em_analise' check (status in ('em_analise', 'aprovado', 'reprovado', 'concluido', 'pausado')),
  destaque_home boolean not null default false,
  ordem_destaque integer,
  constraint listings_featured_order_check check (
    (destaque_home and ordem_destaque is not null and ordem_destaque > 0)
    or (not destaque_home and ordem_destaque is null)
  ),
  motivo_reprovacao text,
  price text not null,
  bedrooms integer not null default 0,
  bathrooms integer not null default 0,
  parking_spaces integer not null default 0,
  area integer not null,
  city text not null default 'Ipuã-SP',
  cep text,
  number text,
  street text,
  neighborhood text not null,
  address text not null,
  description text not null,
  image text,
  images jsonb not null default '[]'::jsonb,
  advertiser text not null,
  phone text not null,
  latitude double precision not null,
  longitude double precision not null,
  visualizacoes integer not null default 0 check (visualizacoes >= 0),
  whatsapp_clicks integer not null default 0 check (whatsapp_clicks >= 0),
  created_at timestamptz not null default now(),
  constraint listings_neighborhood_city_fkey
    foreign key (city, neighborhood)
    references public.neighborhoods (city, name)
    on update cascade
    on delete restrict
);

create index if not exists listings_status_created_at_idx
  on public.listings (status, created_at desc);

create index if not exists listings_home_featured_order_idx
  on public.listings (ordem_destaque, id)
  where status = 'aprovado' and destaque_home = true;

create or replace function public.get_public_professional_directory()
returns table (
  slug text,
  professional_type text,
  professional_name text,
  city text,
  description text,
  logo_url text,
  cover_url text,
  active_listing_count bigint
)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    profile.public_slug,
    profile.tipo_usuario,
    coalesce(
      nullif(btrim(profile.public_display_name), ''),
      case when profile.tipo_usuario = 'imobiliaria' then profile.nome_imobiliaria else profile.nome_completo end
    ),
    coalesce(
      nullif(btrim(profile.public_city), ''),
      (
        select listing.city
        from public.listings as listing
        where listing.user_id = profile.user_id
          and listing.status = 'aprovado'
        order by listing.created_at desc
        limit 1
      )
    ),
    profile.public_description,
    profile.public_logo_url,
    profile.public_cover_url,
    (
      select count(*)::bigint
      from public.listings as listing
      where listing.user_id = profile.user_id
        and listing.status = 'aprovado'
    )
  from public.user_profiles as profile
  where profile.tipo_usuario in ('corretor', 'imobiliaria')
    and nullif(btrim(profile.public_slug), '') is not null
    and nullif(btrim(coalesce(
      nullif(btrim(profile.public_display_name), ''),
      case when profile.tipo_usuario = 'imobiliaria' then profile.nome_imobiliaria else profile.nome_completo end
    )), '') is not null
  order by 3;
$$;

revoke all on function public.get_public_professional_directory() from public;
grant execute on function public.get_public_professional_directory() to anon, authenticated;

create or replace function public.increment_listing_views(target_listing_id bigint)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  view_count integer;
begin
  update public.listings as listing
  set visualizacoes = listing.visualizacoes + 1
  where listing.id = target_listing_id
    and listing.status = 'aprovado'
    and listing.user_id is distinct from auth.uid()
  returning listing.visualizacoes into view_count;

  return view_count;
end;
$$;

revoke all on function public.increment_listing_views(bigint) from public, anon, authenticated;
grant execute on function public.increment_listing_views(bigint) to anon, authenticated;

create or replace function public.increment_listing_whatsapp_clicks(target_listing_id bigint)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  click_count integer;
begin
  update public.listings as listing
  set whatsapp_clicks = listing.whatsapp_clicks + 1
  where listing.id = target_listing_id
    and listing.status = 'aprovado'
  returning listing.whatsapp_clicks into click_count;

  return click_count;
end;
$$;

revoke all on function public.increment_listing_whatsapp_clicks(bigint) from public, anon, authenticated;
grant execute on function public.increment_listing_whatsapp_clicks(bigint) to anon, authenticated;

alter table public.listings enable row level security;

create table if not exists public.admin_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

alter table public.admin_users enable row level security;

create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.admin_users where user_id = auth.uid()
  );
$$;

revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to authenticated, anon;

alter table public.neighborhoods enable row level security;

drop policy if exists "Anyone can view active neighborhoods" on public.neighborhoods;
create policy "Anyone can view active neighborhoods"
on public.neighborhoods for select
using (active or public.is_admin());

drop policy if exists "Admins can create neighborhoods" on public.neighborhoods;
create policy "Admins can create neighborhoods"
on public.neighborhoods for insert
to authenticated
with check (public.is_admin());

drop policy if exists "Admins can update neighborhoods" on public.neighborhoods;
create policy "Admins can update neighborhoods"
on public.neighborhoods for update
to authenticated
using (public.is_admin())
with check (public.is_admin());

drop policy if exists "Admins can delete neighborhoods" on public.neighborhoods;
create policy "Admins can delete neighborhoods"
on public.neighborhoods for delete
to authenticated
using (public.is_admin());

grant select on public.neighborhoods to anon, authenticated;
grant insert, update, delete on public.neighborhoods to authenticated;

drop policy if exists "Users can view their admin record" on public.admin_users;
create policy "Users can view their admin record"
on public.admin_users for select
to authenticated
using (auth.uid() = user_id);

create policy "Anyone can read published listings"
on public.listings for select
using (status = 'aprovado' or auth.uid() = user_id or public.is_admin());

create policy "Users can create their own listings"
on public.listings for insert
to authenticated
with check (auth.uid() = user_id and status = 'em_analise');

create policy "Users can update their own listings"
on public.listings for update
to authenticated
using (auth.uid() = user_id or public.is_admin())
with check (public.is_admin() or (auth.uid() = user_id and status in ('em_analise', 'concluido')));

create policy "Users can delete their own listings"
on public.listings for delete
to authenticated
using (auth.uid() = user_id or public.is_admin());

create table if not exists public.favorites (
  user_id uuid not null references auth.users(id) on delete cascade,
  listing_id bigint not null references public.listings(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint favorites_pkey primary key (user_id, listing_id)
);

create index if not exists favorites_user_created_at_idx
  on public.favorites (user_id, created_at desc);

create index if not exists favorites_listing_id_idx
  on public.favorites (listing_id);

alter table public.favorites enable row level security;

revoke all on public.favorites from public, anon, authenticated;
grant select, insert, delete on public.favorites to authenticated;

create policy "Users can view their own favorites"
on public.favorites for select
to authenticated
using (auth.uid() = user_id);

create policy "Users can create their own favorites"
on public.favorites for insert
to authenticated
with check (
  auth.uid() = user_id
  and exists (
    select 1
    from public.listings
    where listings.id = listing_id
      and listings.status = 'aprovado'
  )
);

create policy "Users can delete their own favorites"
on public.favorites for delete
to authenticated
using (auth.uid() = user_id);

create or replace function public.count_my_listing_favorites()
returns bigint
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select count(*)::bigint
  from public.favorites as favorite
  join public.listings as listing on listing.id = favorite.listing_id
  where listing.user_id = auth.uid()
    and favorite.user_id <> listing.user_id;
$$;

revoke all on function public.count_my_listing_favorites() from public, anon, authenticated;
grant execute on function public.count_my_listing_favorites() to authenticated;

create or replace function public.count_my_listing_favorites_by_listing()
returns table (listing_id bigint, favorite_count bigint)
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select
    listing.id,
    count(favorite.user_id)::bigint
  from public.listings as listing
  left join public.favorites as favorite
    on favorite.listing_id = listing.id
    and favorite.user_id <> listing.user_id
  where listing.user_id = auth.uid()
  group by listing.id;
$$;

revoke all on function public.count_my_listing_favorites_by_listing() from public, anon, authenticated;
grant execute on function public.count_my_listing_favorites_by_listing() to authenticated;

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

drop trigger if exists listings_require_active_neighborhood on public.listings;
create trigger listings_require_active_neighborhood
before insert or update on public.listings
for each row execute function public.require_active_listing_neighborhood();

insert into storage.buckets (id, name, public)
values ('property-images', 'property-images', true)
on conflict (id) do update set public = true;

create policy "Public can view property images"
on storage.objects for select
using (bucket_id = 'property-images');

create policy "Authenticated users can upload their property images"
on storage.objects for insert
to authenticated
with check (
  bucket_id = 'property-images'
  and auth.uid()::text = (storage.foldername(name))[1]
);

create policy "Users can update their property images"
on storage.objects for update
to authenticated
using (
  bucket_id = 'property-images'
  and auth.uid()::text = (storage.foldername(name))[1]
)
with check (
  bucket_id = 'property-images'
  and auth.uid()::text = (storage.foldername(name))[1]
);

create policy "Users can delete their property images"
on storage.objects for delete
to authenticated
using (
  bucket_id = 'property-images'
  and auth.uid()::text = (storage.foldername(name))[1]
);

create table if not exists public.listing_metric_events (
  id bigint generated always as identity primary key,
  listing_id bigint not null references public.listings(id) on delete cascade,
  metric_type text not null check (metric_type in ('view', 'whatsapp_click', 'favorite')),
  created_at timestamptz not null default now(),
  event_origin text not null default 'live' check (event_origin in ('live', 'demo'))
);

create index if not exists listing_metric_events_listing_created_idx
  on public.listing_metric_events (listing_id, created_at desc);

alter table public.listing_metric_events enable row level security;
revoke all on public.listing_metric_events from public, anon, authenticated;

create or replace function public.increment_listing_views(target_listing_id bigint)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  view_count integer;
begin
  update public.listings as listing
  set visualizacoes = listing.visualizacoes + 1
  where listing.id = target_listing_id
    and listing.status = 'aprovado'
    and listing.user_id is distinct from auth.uid()
  returning listing.visualizacoes into view_count;

  if view_count is not null then
    insert into public.listing_metric_events (listing_id, metric_type)
    values (target_listing_id, 'view');
  end if;

  return view_count;
end;
$$;

revoke all on function public.increment_listing_views(bigint) from public, anon, authenticated;
grant execute on function public.increment_listing_views(bigint) to anon, authenticated;

create or replace function public.increment_listing_whatsapp_clicks(target_listing_id bigint)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  click_count integer;
begin
  update public.listings as listing
  set whatsapp_clicks = listing.whatsapp_clicks + 1
  where listing.id = target_listing_id
    and listing.status = 'aprovado'
  returning listing.whatsapp_clicks into click_count;

  if click_count is not null then
    insert into public.listing_metric_events (listing_id, metric_type)
    values (target_listing_id, 'whatsapp_click');
  end if;

  return click_count;
end;
$$;

revoke all on function public.increment_listing_whatsapp_clicks(bigint) from public, anon, authenticated;
grant execute on function public.increment_listing_whatsapp_clicks(bigint) to anon, authenticated;

create or replace function public.record_listing_favorite_event()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  listing_owner_id uuid;
begin
  select listing.user_id
  into listing_owner_id
  from public.listings as listing
  where listing.id = new.listing_id;

  if listing_owner_id is not null and new.user_id <> listing_owner_id then
    insert into public.listing_metric_events (listing_id, metric_type)
    values (new.listing_id, 'favorite');
  end if;

  return new;
end;
$$;

revoke all on function public.record_listing_favorite_event() from public, anon, authenticated;

drop trigger if exists favorites_record_listing_metric on public.favorites;
create trigger favorites_record_listing_metric
after insert on public.favorites
for each row execute function public.record_listing_favorite_event();

create or replace function public.get_company_listing_metrics_by_period(period_start date, period_end date)
returns table (
  listing_id bigint,
  visualizacoes bigint,
  whatsapp_clicks bigint,
  favoritos bigint
)
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.uid() is null then
    raise exception 'É necessário entrar na conta para consultar as métricas.'
      using errcode = '28000';
  end if;

  if period_start is null or period_end is null or period_start > period_end then
    raise exception 'Informe um intervalo de datas válido.'
      using errcode = '22007';
  end if;

  return query
  select
    listing.id,
    count(event.id) filter (where event.metric_type = 'view'),
    count(event.id) filter (where event.metric_type = 'whatsapp_click'),
    count(event.id) filter (where event.metric_type = 'favorite')
  from public.listings as listing
  left join public.listing_metric_events as event
    on event.listing_id = listing.id
    and event.created_at >= (period_start::timestamp at time zone 'America/Sao_Paulo')
    and event.created_at < ((period_end + 1)::timestamp at time zone 'America/Sao_Paulo')
  where listing.user_id = auth.uid()
  group by listing.id;
end;
$$;

revoke all on function public.get_company_listing_metrics_by_period(date, date) from public, anon, authenticated;
grant execute on function public.get_company_listing_metrics_by_period(date, date) to authenticated;
