begin;

-- A featured placement is an actual seven-day campaign; queued time never consumes
-- display time. These columns remain the public carousel projection.
alter table public.listings
  add column if not exists destaque_ativado_em timestamptz,
  add column if not exists destaque_expira_em timestamptz,
  add column if not exists destaque_fila_em timestamptz,
  add column if not exists destaque_origem text;

alter table public.listings
  drop constraint if exists listings_destaque_origem_check,
  add constraint listings_destaque_origem_check
    check (destaque_origem is null or destaque_origem in ('plano', 'compra', 'admin'));

alter table public.billing_transactions
  drop constraint if exists billing_transactions_transaction_type_check,
  add constraint billing_transactions_transaction_type_check
    check (transaction_type in (
      'individual_listing', 'individual_reactivation', 'subscription', 'featured_listing'
    ));

create table if not exists public.featured_listing_campaigns (
  id uuid primary key default gen_random_uuid(),
  listing_id bigint not null references public.listings(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  source text not null check (source in ('plan', 'purchase', 'admin')),
  status text not null check (status in ('queued', 'active', 'expired', 'cancelled')),
  billing_transaction_id uuid references public.billing_transactions(id) on delete set null,
  plan_activation_counted boolean not null default false,
  queued_at timestamptz not null default now(),
  activated_at timestamptz,
  expires_at timestamptz,
  ended_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (
    (status = 'active' and activated_at is not null and expires_at is not null)
    or status <> 'active'
  )
);

drop index if exists public.featured_campaign_one_open_per_listing;
drop index if exists public.featured_campaign_open_listing_idx;
create unique index if not exists featured_campaign_one_open_per_listing
  on public.featured_listing_campaigns(listing_id)
  where status in ('queued', 'active');
create unique index if not exists featured_campaign_transaction_unique
  on public.featured_listing_campaigns(billing_transaction_id)
  where billing_transaction_id is not null;
create index if not exists featured_campaign_queue_fifo_idx
  on public.featured_listing_campaigns(queued_at, id)
  where status = 'queued';
create index if not exists featured_campaign_active_expiry_idx
  on public.featured_listing_campaigns(expires_at)
  where status = 'active';

alter table public.featured_listing_campaigns enable row level security;
revoke all on public.featured_listing_campaigns from public, anon, authenticated;
grant select on public.featured_listing_campaigns to service_role;

drop trigger if exists listings_enforce_professional_feature_limit on public.listings;

-- Preserve the existing carousel data, cap it globally, and queue any legacy
-- over-cap entries in their prior display order.
with ranked as (
  select listing.id, listing.user_id, listing.destaque_ativado_em,
    listing.destaque_expira_em, listing.destaque_fila_em, listing.destaque_origem,
    row_number() over (
      order by listing.ordem_destaque nulls last, listing.created_at, listing.id
    ) as position
  from public.listings as listing
  where listing.destaque_home and listing.status = 'aprovado'
)
insert into public.featured_listing_campaigns (
  listing_id, user_id, source, status, queued_at, activated_at, expires_at,
  plan_activation_counted
)
select ranked.id, ranked.user_id,
  coalesce(ranked.destaque_origem, 'admin'),
  case when ranked.position <= 20 then 'active' else 'queued' end,
  coalesce(ranked.destaque_fila_em, now()),
  case when ranked.position <= 20 then coalesce(ranked.destaque_ativado_em, now()) else null end,
  case when ranked.position <= 20 then
    coalesce(ranked.destaque_expira_em, coalesce(ranked.destaque_ativado_em, now()) + interval '7 days')
    else null end,
  coalesce(ranked.destaque_origem, 'admin') = 'plan'
from ranked
on conflict do nothing;

update public.listings
set destaque_home = false,
    ordem_destaque = null,
    destaque_ativado_em = null,
    destaque_expira_em = null,
    destaque_fila_em = null,
    destaque_origem = null
where destaque_home and status <> 'aprovado';

with ranked as (
  select listing.id, row_number() over (
    order by listing.ordem_destaque nulls last, listing.created_at, listing.id
  ) as position
  from public.listings as listing
  where listing.destaque_home and listing.status = 'aprovado'
)
update public.listings as listing
set destaque_home = false,
    ordem_destaque = null,
    destaque_ativado_em = null,
    destaque_expira_em = null,
    destaque_fila_em = now(),
    destaque_origem = coalesce(listing.destaque_origem, 'admin')
from ranked
where listing.id = ranked.id
  and ranked.position > 20;

with ranked as (
  select listing.id, listing.destaque_ativado_em, listing.destaque_expira_em,
    listing.destaque_origem,
    row_number() over (
      order by listing.ordem_destaque nulls last, listing.created_at, listing.id
    ) as position
  from public.listings as listing
  where listing.destaque_home and listing.status = 'aprovado'
)
update public.listings as listing
set destaque_ativado_em = coalesce(ranked.destaque_ativado_em, now()),
    destaque_expira_em = coalesce(
      ranked.destaque_expira_em,
      coalesce(ranked.destaque_ativado_em, now()) + interval '7 days'
    ),
    destaque_fila_em = null,
    destaque_origem = coalesce(ranked.destaque_origem, 'admin')
from ranked
where listing.id = ranked.id
  and ranked.position <= 20;

create or replace function public.process_featured_listing_queue()
returns integer
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  campaign public.featured_listing_campaigns;
  listing_row public.listings;
  active_count integer;
  plan_limit integer;
  weekly_activations integer;
  activated_count integer := 0;
  owner_type text;
  skipped_campaign_ids uuid[] := '{}'::uuid[];
begin
  perform pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
  perform set_config('app.featured_action', 'worker', true);

  update public.featured_listing_campaigns
  set status = 'expired', ended_at = now(), updated_at = now()
  where status = 'active' and expires_at <= now();

  update public.listings as listing
  set destaque_home = false,
      ordem_destaque = null,
      destaque_ativado_em = null,
      destaque_expira_em = null,
      destaque_fila_em = null,
      destaque_origem = null
  where listing.destaque_home
    and listing.destaque_expira_em is not null
    and listing.destaque_expira_em <= now();

  loop
    select count(*)::integer into active_count
    from public.featured_listing_campaigns as current_campaign
    join public.listings as current_listing on current_listing.id = current_campaign.listing_id
    where current_campaign.status = 'active'
      and current_campaign.expires_at > now()
      and current_listing.destaque_home;
    exit when active_count >= 20;

    select * into campaign
    from public.featured_listing_campaigns
    where status = 'queued'
      and not (id = any(skipped_campaign_ids))
    order by queued_at, id
    limit 1
    for update skip locked;
    exit when not found;

    select * into listing_row
    from public.listings
    where id = campaign.listing_id
    for update;
    if not found or listing_row.status <> 'aprovado' then
      update public.featured_listing_campaigns
      set status = 'cancelled', ended_at = now(), updated_at = now()
      where id = campaign.id;
      continue;
    end if;
    if listing_row.destaque_home and listing_row.destaque_expira_em > now() then
      exit;
    end if;

    if campaign.source = 'plan' then
      select profile.tipo_usuario, plan.featured_listing_limit
      into owner_type, plan_limit
      from public.user_profiles as profile
      join public.user_subscriptions as subscription on subscription.user_id = profile.user_id
      join public.billing_plans as plan on plan.id = subscription.plan_id
      where profile.user_id = campaign.user_id
        and profile.tipo_usuario in ('corretor', 'imobiliaria')
        and subscription.status = 'active'
        and subscription.current_period_ends_at > now()
        and plan.active
        and plan.account_type = profile.tipo_usuario;
      if plan_limit is null then
        update public.featured_listing_campaigns
        set status = 'cancelled', ended_at = now(), updated_at = now()
        where id = campaign.id;
        continue;
      end if;

      if (
        select count(*) from public.featured_listing_campaigns as reservation
        where reservation.user_id = campaign.user_id
          and reservation.source = 'plan'
          and reservation.status in ('queued', 'active')
      ) > plan_limit then
        update public.featured_listing_campaigns
        set status = 'cancelled', ended_at = now(), updated_at = now()
        where id = campaign.id;
        continue;
      end if;

      select count(*)::integer into weekly_activations
      from public.featured_listing_campaigns as recent
      where recent.user_id = campaign.user_id
        and recent.plan_activation_counted
        and recent.activated_at > now() - interval '7 days';
      if weekly_activations >= 2 then
        skipped_campaign_ids := array_append(skipped_campaign_ids, campaign.id);
        continue;
      end if;
    end if;

    update public.featured_listing_campaigns
    set status = 'active',
        activated_at = now(),
        expires_at = now() + interval '7 days',
        plan_activation_counted = (campaign.source = 'plan'),
        updated_at = now()
    where id = campaign.id;

    update public.listings
    set destaque_home = true,
        ordem_destaque = coalesce((select max(ordem_destaque) from public.listings where destaque_home), 0) + 1,
        destaque_ativado_em = now(),
        destaque_expira_em = now() + interval '7 days',
        destaque_fila_em = null,
        destaque_origem = campaign.source
    where id = campaign.listing_id;
    activated_count := activated_count + 1;
  end loop;

  return activated_count;
end;
$$;

revoke all on function public.process_featured_listing_queue() from public, anon, authenticated;
grant execute on function public.process_featured_listing_queue() to service_role;

create or replace function public.enforce_professional_feature_limit()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  is_admin_actor boolean := coalesce(public.is_admin(), false);
  active_count integer;
  existing_campaign public.featured_listing_campaigns;
begin
  if current_setting('app.featured_action', true) in ('plan', 'purchase', 'worker', 'confirmation') then
    return new;
  end if;

  if tg_op = 'UPDATE' and (
    old.destaque_home is distinct from new.destaque_home
    or old.user_id is distinct from new.user_id
    or old.destaque_ativado_em is distinct from new.destaque_ativado_em
    or old.destaque_expira_em is distinct from new.destaque_expira_em
    or old.destaque_fila_em is distinct from new.destaque_fila_em
    or old.destaque_origem is distinct from new.destaque_origem
  ) and not is_admin_actor and auth.role() is distinct from 'service_role' then
    raise exception 'O destaque só pode ser alterado por uma operação autorizada.'
      using errcode = '42501';
  end if;

  if not new.destaque_home then
    if tg_op = 'UPDATE' and old.destaque_home then
      update public.featured_listing_campaigns
      set status = 'cancelled', ended_at = now(), updated_at = now()
      where listing_id = old.id
        and source = coalesce(old.destaque_origem, 'admin')
        and status in ('active', 'queued');
      new.ordem_destaque := null;
      new.destaque_ativado_em := null;
      new.destaque_expira_em := null;
      new.destaque_fila_em := null;
      new.destaque_origem := null;
    elsif tg_op = 'UPDATE' and is_admin_actor then
      update public.featured_listing_campaigns
      set status = 'cancelled', ended_at = now(), updated_at = now()
      where listing_id = old.id and status = 'queued';
      new.ordem_destaque := null;
      new.destaque_ativado_em := null;
      new.destaque_expira_em := null;
      new.destaque_fila_em := null;
      new.destaque_origem := null;
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' and old.destaque_home then return new; end if;

  if not is_admin_actor and auth.role() is distinct from 'service_role' then
    raise exception 'O destaque só pode ser ativado por uma operação autorizada.'
      using errcode = '42501';
  end if;
  if new.status is distinct from 'aprovado' then
    raise exception 'Somente anúncios aprovados podem receber destaque.'
      using errcode = '23514';
  end if;

  if is_admin_actor then
    if not pg_try_advisory_xact_lock(hashtextextended('featured-listings-global', 0)) then
      raise exception 'A vitrine está sendo atualizada; tente novamente.'
        using errcode = '40001';
    end if;
  else
    perform pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
  end if;
  if exists (
    select 1 from public.billing_transactions
    where listing_id = new.id
      and transaction_type = 'featured_listing'
      and status in ('pendente_pagamento', 'aguardando_confirmacao')
  ) then
    raise exception 'Este anúncio possui uma compra de destaque pendente; aguarde a confirmação antes de alterar o destaque.'
      using errcode = '23514';
  end if;

  select * into existing_campaign
  from public.featured_listing_campaigns
  where listing_id = new.id and status in ('queued', 'active')
  limit 1
  for update;
  if found then
    if is_admin_actor and existing_campaign.source = 'plan' then
      update public.featured_listing_campaigns
      set source = 'admin', updated_at = now()
      where id = existing_campaign.id;
      existing_campaign.source := 'admin';
    end if;
    if existing_campaign.status = 'active' then
      new.destaque_home := true;
      new.ordem_destaque := coalesce(
        new.ordem_destaque,
        coalesce((select max(ordem_destaque) from public.listings where destaque_home), 0) + 1
      );
      new.destaque_ativado_em := existing_campaign.activated_at;
      new.destaque_expira_em := existing_campaign.expires_at;
      new.destaque_fila_em := null;
    else
      new.destaque_home := false;
      new.ordem_destaque := null;
      new.destaque_ativado_em := null;
      new.destaque_expira_em := null;
      new.destaque_fila_em := existing_campaign.queued_at;
    end if;
    new.destaque_origem := existing_campaign.source;
    return new;
  end if;
  select count(*)::integer into active_count
  from public.listings
  where destaque_home and id is distinct from new.id;

  if active_count >= 20 then
    new.destaque_home := false;
    new.ordem_destaque := null;
    new.destaque_ativado_em := null;
    new.destaque_expira_em := null;
    new.destaque_fila_em := now();
    new.destaque_origem := 'admin';
    insert into public.featured_listing_campaigns (
      listing_id, user_id, source, status, queued_at
    ) values (new.id, new.user_id, 'admin', 'queued', now())
    on conflict do nothing;
    return new;
  end if;

  new.destaque_ativado_em := now();
  new.destaque_expira_em := now() + interval '7 days';
  new.destaque_fila_em := null;
  new.destaque_origem := 'admin';
  new.ordem_destaque := active_count + 1;
  insert into public.featured_listing_campaigns (
    listing_id, user_id, source, status, queued_at, activated_at, expires_at
  ) values (new.id, new.user_id, 'admin', 'active', now(), now(), now() + interval '7 days')
  on conflict do nothing;
  return new;
end;
$$;

revoke all on function public.enforce_professional_feature_limit() from public, anon, authenticated;
drop trigger if exists listings_enforce_professional_feature_limit on public.listings;
create trigger listings_enforce_professional_feature_limit
before insert or update of destaque_home, ordem_destaque, user_id,
  destaque_ativado_em, destaque_expira_em, destaque_fila_em, destaque_origem
on public.listings
for each row execute function public.enforce_professional_feature_limit();

create or replace function public.request_featured_listing_activation(target_listing_id bigint)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  caller_id uuid := auth.uid();
  owner_type text;
  feature_limit integer;
  reservation_count integer;
  weekly_activations integer;
  current_campaign public.featured_listing_campaigns;
begin
  if caller_id is null then
    raise exception 'É necessário entrar na conta para ativar o destaque.'
      using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
  perform pg_advisory_xact_lock(hashtextextended(caller_id::text, 0));

  perform 1 from public.listings
  where id = target_listing_id and user_id = caller_id and status = 'aprovado'
  for update;
  if not found then
    raise exception 'O anúncio aprovado não pertence à conta atual.'
      using errcode = '42501';
  end if;

  select profile.tipo_usuario, plan.featured_listing_limit
  into owner_type, feature_limit
  from public.user_profiles as profile
  join public.user_subscriptions as subscription on subscription.user_id = profile.user_id
  join public.billing_plans as plan on plan.id = subscription.plan_id
  where profile.user_id = caller_id
    and profile.tipo_usuario in ('corretor', 'imobiliaria')
    and subscription.status = 'active'
    and subscription.current_period_ends_at > now()
    and plan.active
    and plan.account_type = profile.tipo_usuario;
  if feature_limit is null then
    raise exception 'É necessário ter um plano profissional ativo para usar o destaque incluso.'
      using errcode = '23514';
  end if;

  if exists (
    select 1 from public.billing_transactions
    where listing_id = target_listing_id
      and transaction_type = 'featured_listing'
      and status in ('pendente_pagamento', 'aguardando_confirmacao')
  ) then
    raise exception 'Este anúncio possui uma compra de destaque pendente; aguarde a confirmação antes de usar o destaque do plano.'
      using errcode = '23514';
  end if;

  select * into current_campaign
  from public.featured_listing_campaigns
  where listing_id = target_listing_id
    and status in ('queued', 'active')
  limit 1;
  if found then
    return current_campaign.status;
  end if;

  select count(*)::integer into reservation_count
  from public.featured_listing_campaigns
  where user_id = caller_id and source = 'plan' and status in ('queued', 'active');
  if reservation_count >= feature_limit then
    raise exception 'O limite simultâneo de destaques deste plano foi atingido (%).', feature_limit
      using errcode = '23514';
  end if;

  select count(*)::integer into weekly_activations
  from public.featured_listing_campaigns
  where user_id = caller_id
    and plan_activation_counted
    and activated_at > now() - interval '7 days';
  if weekly_activations >= 2 then
    raise exception 'O limite de duas ativações de destaque por período de sete dias foi atingido.'
      using errcode = '23514';
  end if;

  insert into public.featured_listing_campaigns (
    listing_id, user_id, source, status, queued_at
  ) values (target_listing_id, caller_id, 'plan', 'queued', now());
  perform set_config('app.featured_action', 'plan', true);
  update public.listings
  set destaque_home = false,
      ordem_destaque = null,
      destaque_ativado_em = null,
      destaque_expira_em = null,
      destaque_fila_em = now(),
      destaque_origem = 'plan'
  where id = target_listing_id
    and not (destaque_home and destaque_expira_em > now());
  perform public.process_featured_listing_queue();

  select status into current_campaign.status
  from public.featured_listing_campaigns
  where listing_id = target_listing_id and status in ('queued', 'active')
  limit 1;
  return coalesce(current_campaign.status, 'queued');
end;
$$;

revoke all on function public.request_featured_listing_activation(bigint)
  from public, anon, authenticated;

-- Owner-facing contract for the dashboard: the returned row reports active
-- carousel flags and queue timestamps from the same authoritative mutation.
create or replace function public.request_plan_featured_listing(target_listing_id bigint)
returns public.listings
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  result_listing public.listings;
begin
  perform public.request_featured_listing_activation(target_listing_id);
  select * into result_listing
  from public.listings
  where id = target_listing_id and user_id = auth.uid();
  if result_listing.id is null then
    raise exception 'O anúncio não pertence à conta atual.' using errcode = '42501';
  end if;
  return result_listing;
end;
$$;

revoke all on function public.request_plan_featured_listing(bigint) from public, anon;
grant execute on function public.request_plan_featured_listing(bigint) to authenticated;

create or replace function public.create_featured_listing_checkout(target_listing_id bigint)
returns public.billing_transactions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_listing public.listings;
  target_transaction public.billing_transactions;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A criação do checkout deve ser solicitada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
  perform pg_advisory_xact_lock(hashtextextended('featured-checkout:' || target_listing_id::text, 0));
  select * into target_listing
  from public.listings
  where id = target_listing_id
  for update;
  if not found or target_listing.status <> 'aprovado' then
    raise exception 'O anúncio aprovado não foi encontrado.'
      using errcode = 'P0002';
  end if;

  if exists (
    select 1 from public.featured_listing_campaigns
    where listing_id = target_listing_id and status in ('queued', 'active')
  ) then
    raise exception 'Este anúncio já possui um destaque ativo ou na fila.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where listing_id = target_listing_id
    and user_id = target_listing.user_id
    and transaction_type = 'featured_listing'
    and amount_cents = 1990
    and currency = 'BRL'
    and status in ('pendente_pagamento', 'aguardando_confirmacao')
  order by created_at desc
  limit 1
  for update;
  if found then return target_transaction; end if;

  insert into public.billing_transactions (
    user_id, listing_id, transaction_type, amount_cents, currency, status,
    idempotency_key, metadata
  ) values (
    target_listing.user_id, target_listing.id, 'featured_listing', 1990, 'BRL',
    'pendente_pagamento',
    'featured_listing:' || target_listing.user_id::text || ':' || target_listing.id::text || ':' || gen_random_uuid()::text,
    jsonb_build_object('source', 'purchase', 'display_days', 7)
  ) returning * into target_transaction;
  return target_transaction;
end;
$$;

revoke all on function public.create_featured_listing_checkout(bigint) from public, anon, authenticated;
grant execute on function public.create_featured_listing_checkout(bigint) to service_role;

create or replace function public.record_featured_listing_checkout(
  target_transaction_id uuid,
  external_preference_id text,
  checkout_url text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'O checkout só pode ser registrado pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(external_preference_id), '') is null
    or nullif(btrim(checkout_url), '') is null
    or btrim(checkout_url) !~ '^https://([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)*mercadopago\.com(\.br)?(/|$)'
  then
    raise exception 'A preferência de checkout é inválida.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
  for update;
  if target_transaction.id is null
    or target_transaction.transaction_type <> 'featured_listing'
    or target_transaction.amount_cents <> 1990
    or target_transaction.currency <> 'BRL'
    or (target_transaction.metadata ->> 'source') is distinct from 'purchase'
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'A cobrança avulsa não está disponível para checkout.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      provider = 'mercado_pago',
      metadata = metadata || jsonb_build_object(
        'provider_preference_id', external_preference_id,
        'checkout_url', checkout_url
      ),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.record_featured_listing_checkout(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.record_featured_listing_checkout(uuid, text, text) to service_role;

create or replace function public.confirm_listing_billing_transaction(
  target_transaction_id uuid,
  external_payment_id text,
  selected_payment_method text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  selected_plan public.billing_plans;
  current_subscription public.user_subscriptions;
  target_billing_period text;
  target_period_days integer;
  period_start timestamptz;
  period_end timestamptz;
  target_listing public.listings;
  target_type text;
  current_campaign public.featured_listing_campaigns;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Confirmação de pagamento permitida somente pelo serviço de webhook.'
      using errcode = '42501';
  end if;
  if nullif(btrim(external_payment_id), '') is null
    or selected_payment_method is null
    or selected_payment_method not in ('pix', 'credit_card', 'other') then
    raise exception 'A confirmação exige um identificador externo e um meio de pagamento válido.'
      using errcode = '23514';
  end if;

  select transaction_type into target_type
  from public.billing_transactions
  where id = target_transaction_id;
  if target_type = 'featured_listing' then
    perform pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
  for update;
  if target_transaction.id is null then
    raise exception 'Transação de cobrança não encontrada.' using errcode = 'P0002';
  end if;
  if target_transaction.transaction_type in ('individual_listing', 'individual_reactivation', 'featured_listing')
    and selected_payment_method not in ('pix', 'credit_card') then
    raise exception 'Este anúncio aceita somente Pix ou cartão de crédito.' using errcode = '23514';
  end if;
  if target_transaction.status = 'pago' then
    if target_transaction.provider_payment_id = external_payment_id then return; end if;
    raise exception 'A transação já foi confirmada com outro identificador.' using errcode = '23514';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'A transação não está aguardando confirmação.' using errcode = '23514';
  end if;

  if target_transaction.transaction_type = 'featured_listing' then
    if target_transaction.amount_cents <> 1990
      or target_transaction.currency <> 'BRL'
      or (target_transaction.metadata ->> 'source') is distinct from 'purchase'
      or target_transaction.listing_id is null then
      raise exception 'A cobrança do destaque não corresponde ao valor esperado.' using errcode = '23514';
    end if;
    select * into target_listing
    from public.listings
    where id = target_transaction.listing_id
      and user_id = target_transaction.user_id
      and status = 'aprovado'
    for update;
    if not found then
      raise exception 'O anúncio aprovado associado ao destaque não foi encontrado.' using errcode = '23514';
    end if;
  elsif target_transaction.transaction_type = 'subscription' then
    target_billing_period := coalesce(target_transaction.metadata ->> 'billing_period', 'monthly');
    target_period_days := case target_billing_period
      when 'monthly' then 30 when 'quarterly' then 90 when 'annual' then 365 else null end;
    select * into selected_plan
    from public.billing_plans
    where id = target_transaction.plan_id and active;
    if selected_plan.id is null
      or target_period_days is null
      or public.professional_subscription_price_cents(target_transaction.plan_id, target_billing_period)
        is distinct from target_transaction.amount_cents then
      raise exception 'O plano, a periodicidade ou o valor associado ao pagamento não são mais válidos.'
        using errcode = '23514';
    end if;
    select * into current_subscription
    from public.user_subscriptions
    where user_id = target_transaction.user_id
    for update;
    if current_subscription.user_id is null
      or current_subscription.pending_plan_id is distinct from target_transaction.plan_id
      or coalesce(current_subscription.pending_billing_period, 'monthly') <> target_billing_period then
      raise exception 'A assinatura não corresponde ao pagamento pendente.'
        using errcode = '23514';
    end if;
  end if;

  perform set_config('app.billing_action', 'payment_confirmed', true);
  perform set_config('app.individual_listing_reactivation', 'on', true);
  update public.billing_transactions
  set status = 'pago',
      provider = 'mercado_pago',
      provider_payment_id = external_payment_id,
      payment_method = selected_payment_method,
      confirmed_at = now(),
      updated_at = now()
  where id = target_transaction.id;

  if target_transaction.transaction_type in ('individual_listing', 'individual_reactivation')
    and target_transaction.listing_id is not null then
    update public.listings
    set billing_status = 'pago',
        status = case when target_transaction.transaction_type = 'individual_reactivation' then 'aprovado' else status end,
        individual_validity_started_at = case
          when target_transaction.transaction_type = 'individual_reactivation' then now()
          else individual_validity_started_at end
    where id = target_transaction.listing_id;
  elsif target_transaction.transaction_type = 'subscription' then
    period_start := case
      when current_subscription.plan_id = target_transaction.plan_id
        and current_subscription.current_period_ends_at > now()
        then current_subscription.current_period_starts_at else now() end;
    period_end := case
      when current_subscription.plan_id = target_transaction.plan_id
        and current_subscription.current_period_ends_at > now()
        then current_subscription.current_period_ends_at + make_interval(days => target_period_days)
      else now() + make_interval(days => target_period_days) end;
    update public.user_subscriptions
    set plan_id = target_transaction.plan_id,
        pending_plan_id = null,
        billing_period = target_billing_period,
        pending_billing_period = null,
        status = 'active',
        payment_status = 'pago',
        current_period_starts_at = period_start,
        current_period_ends_at = period_end,
        updated_at = now()
    where user_id = target_transaction.user_id;
    perform public.enforce_professional_subscription_limits();
  elsif target_transaction.transaction_type = 'featured_listing' then
    perform set_config('app.featured_action', 'confirmation', true);
    select * into current_campaign
    from public.featured_listing_campaigns
    where listing_id = target_transaction.listing_id
      and status in ('queued', 'active')
    limit 1
    for update;

    if found then
      if current_campaign.status = 'active' then
        update public.featured_listing_campaigns
        set source = 'purchase',
            billing_transaction_id = target_transaction.id,
            queued_at = now(),
            activated_at = now(),
            expires_at = now() + interval '7 days',
            ended_at = null,
            updated_at = now()
        where id = current_campaign.id;
        update public.listings as featured_listing
        set destaque_home = true,
            ordem_destaque = coalesce(
              featured_listing.ordem_destaque,
              coalesce((
                select max(current_listing.ordem_destaque)
                from public.listings as current_listing
                where current_listing.destaque_home
                  and current_listing.id is distinct from featured_listing.id
              ), 0) + 1
            ),
            destaque_ativado_em = now(),
            destaque_expira_em = now() + interval '7 days',
            destaque_fila_em = null,
            destaque_origem = 'compra'
        where id = target_transaction.listing_id;
      else
        update public.featured_listing_campaigns
        set source = 'purchase',
            billing_transaction_id = target_transaction.id,
            queued_at = now(),
            updated_at = now()
        where id = current_campaign.id;
        update public.listings
        set destaque_home = false,
            ordem_destaque = null,
            destaque_ativado_em = null,
            destaque_expira_em = null,
            destaque_fila_em = now(),
            destaque_origem = 'compra'
        where id = target_transaction.listing_id;
      end if;
    else
      insert into public.featured_listing_campaigns (
        listing_id, user_id, source, status, billing_transaction_id, queued_at
      ) values (
        target_transaction.listing_id, target_transaction.user_id, 'purchase', 'queued',
        target_transaction.id, now()
      );
      update public.listings
      set destaque_fila_em = now(),
          destaque_origem = 'compra'
      where id = target_transaction.listing_id;
    end if;

    perform public.process_featured_listing_queue();
  end if;
end;
$$;

revoke all on function public.confirm_listing_billing_transaction(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.confirm_listing_billing_transaction(uuid, text, text) to service_role;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    if exists (select 1 from cron.job where jobname = 'process-featured-listing-queue') then
      perform cron.unschedule(jobid)
      from cron.job where jobname = 'process-featured-listing-queue';
    end if;
    perform cron.schedule(
      'process-featured-listing-queue',
      '* * * * *',
      'select public.process_featured_listing_queue();'
    );
  end if;
exception
  when undefined_table or undefined_function then
    raise notice 'pg_cron is unavailable; invoke process_featured_listing_queue() from a trusted scheduler.';
end;
$$;

comment on column public.listings.destaque_ativado_em is
  'Timestamp when the current featured campaign actually became active; queued time is excluded.';
comment on column public.listings.destaque_expira_em is
  'Expiration timestamp for the current seven-day active featured campaign.';
comment on column public.listings.destaque_fila_em is
  'FIFO enqueue timestamp; null while the featured campaign is active.';
comment on column public.listings.destaque_origem is
  'Current featured campaign source: plan inclusion, standalone purchase, or admin.';
comment on table public.featured_listing_campaigns is
  'Auditable featured placements and FIFO reservations; a listing has at most one queued or active campaign.';
comment on index public.featured_campaign_one_open_per_listing is
  'Enforces one active-or-queued campaign per listing.';
comment on function public.process_featured_listing_queue() is
  'Expires elapsed campaigns, then activates eligible reservations FIFO up to the global 20-slot limit.';

commit;
