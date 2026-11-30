begin;

create extension if not exists pg_cron with schema pg_catalog;

alter table public.billing_plans
  add column if not exists plan_kind text not null default 'paid',
  add column if not exists featured_listing_limit integer not null default 0,
  add column if not exists validity_days integer not null default 30,
  add column if not exists plan_code text,
  add column if not exists suggested_monthly_price_cents integer,
  add column if not exists verified_badge boolean not null default false;

alter table public.billing_plans
  drop constraint if exists billing_plans_plan_kind_check,
  drop constraint if exists billing_plans_featured_listing_limit_check,
  drop constraint if exists billing_plans_validity_days_check,
  drop constraint if exists billing_plans_suggested_price_check;

alter table public.billing_plans
  add constraint billing_plans_plan_kind_check
    check (plan_kind in ('paid', 'trial', 'courtesy')),
  add constraint billing_plans_featured_listing_limit_check
    check (featured_listing_limit >= 0),
  add constraint billing_plans_validity_days_check
    check (validity_days > 0),
  add constraint billing_plans_suggested_price_check
    check (suggested_monthly_price_cents is null or suggested_monthly_price_cents >= 0);

create unique index if not exists billing_plans_plan_code_key
  on public.billing_plans(plan_code)
  where plan_code is not null;

insert into public.billing_plans (
  id, account_type, name, active_listing_limit, featured_listing_limit,
  validity_days, monthly_price_cents, plan_kind, plan_code,
  suggested_monthly_price_cents, verified_badge, active
)
values
  ('corretor-teste', 'corretor', 'Corretor Teste / Cortesia', 5, 0, 30, 0, 'courtesy', 'COR-00', 0, false, true),
  ('corretor-10', 'corretor', 'Corretor Essencial', 15, 0, 30, 2990, 'paid', 'COR-01', 3990, true, true),
  ('corretor-25', 'corretor', 'Corretor Profissional', 40, 2, 30, 5990, 'paid', 'COR-02', 7990, true, true),
  ('COR-03', 'corretor', 'Corretor Destaque', 100, 5, 30, 9990, 'paid', 'COR-03', 13990, true, true),
  ('imobiliaria-teste', 'imobiliaria', 'Imobiliária Parceira (Teste)', 20, 1, 30, 0, 'trial', 'IMO-00', 0, true, true),
  ('imobiliaria-50', 'imobiliaria', 'Imobiliária Base', 50, 2, 30, 13990, 'paid', 'IMO-01', 17990, true, true),
  ('imobiliaria-120', 'imobiliaria', 'Imobiliária Crescimento', 150, 5, 30, 22990, 'paid', 'IMO-02', 29990, true, true),
  ('IMO-03', 'imobiliaria', 'Imobiliária Rede / Máximo', 300, 10, 30, 36990, 'paid', 'IMO-03', 47990, true, true)
on conflict (id) do update
set account_type = excluded.account_type,
    name = excluded.name,
    active_listing_limit = excluded.active_listing_limit,
    featured_listing_limit = excluded.featured_listing_limit,
    validity_days = excluded.validity_days,
    monthly_price_cents = excluded.monthly_price_cents,
    plan_kind = excluded.plan_kind,
    plan_code = excluded.plan_code,
    suggested_monthly_price_cents = excluded.suggested_monthly_price_cents,
    verified_badge = excluded.verified_badge,
    active = excluded.active,
    updated_at = now();

alter table public.user_subscriptions
  add column if not exists pending_plan_id text references public.billing_plans(id) on delete set null;

update public.user_subscriptions
set plan_id = case
      when plan_id = 'corretor-cortesia' then 'corretor-teste'
      when plan_id = 'imobiliaria-cortesia' then 'imobiliaria-teste'
      else plan_id
    end,
    pending_plan_id = case
      when pending_plan_id = 'corretor-cortesia' then 'corretor-teste'
      when pending_plan_id = 'imobiliaria-cortesia' then 'imobiliaria-teste'
      else pending_plan_id
    end
where plan_id in ('corretor-cortesia', 'imobiliaria-cortesia')
   or pending_plan_id in ('corretor-cortesia', 'imobiliaria-cortesia');

update public.billing_transactions
set plan_id = case
      when plan_id = 'corretor-cortesia' then 'corretor-teste'
      when plan_id = 'imobiliaria-cortesia' then 'imobiliaria-teste'
      else plan_id
    end
where plan_id in ('corretor-cortesia', 'imobiliaria-cortesia');

delete from public.billing_plans
where id in ('corretor-cortesia', 'imobiliaria-cortesia');

alter table public.user_subscriptions
  drop constraint if exists user_subscriptions_status_check,
  drop constraint if exists user_subscriptions_payment_status_check;

alter table public.user_subscriptions
  add constraint user_subscriptions_status_check
    check (status in ('inactive', 'pending_payment', 'awaiting_confirmation', 'active', 'past_due', 'cancelled', 'suspended')),
  add constraint user_subscriptions_payment_status_check
    check (payment_status in ('isento', 'pendente_pagamento', 'aguardando_confirmacao', 'pago', 'cortesia_admin'));

update public.user_subscriptions as subscription
set current_period_starts_at = coalesce(
      subscription.current_period_starts_at,
      subscription.assigned_at,
      subscription.created_at,
      now()
    ),
    current_period_ends_at = coalesce(
      subscription.current_period_ends_at,
      coalesce(subscription.current_period_starts_at, subscription.assigned_at, subscription.created_at, now())
        + make_interval(days => plan.validity_days)
    )
from public.billing_plans as plan
where plan.id = subscription.plan_id
  and subscription.status = 'active';

alter table public.listings
  add column if not exists subscription_paused_at timestamptz,
  add column if not exists subscription_pause_reason text;

alter table public.listings
  drop constraint if exists listings_subscription_pause_reason_check;

alter table public.listings
  add constraint listings_subscription_pause_reason_check
    check (subscription_pause_reason is null or subscription_pause_reason in (
      'subscription_expired',
      'subscription_suspended',
      'subscription_inactive',
      'listing_limit_exceeded'
    ));

create or replace function public.is_professional_subscription_active(target_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.user_profiles as profile
    join public.user_subscriptions as subscription on subscription.user_id = profile.user_id
    join public.billing_plans as plan on plan.id = subscription.plan_id
    where profile.user_id = target_user_id
      and profile.tipo_usuario in ('corretor', 'imobiliaria')
      and subscription.status = 'active'
      and subscription.current_period_ends_at > now()
      and plan.active
      and plan.account_type = profile.tipo_usuario
  );
$$;

revoke all on function public.is_professional_subscription_active(uuid) from public, anon, authenticated;

create or replace function public.is_professional_listing_public(target_user_id uuid, target_listing_id bigint)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.listings as target_listing
    where target_listing.id = target_listing_id
      and target_listing.user_id = target_user_id
      and target_listing.status = 'aprovado'
      and (
        not exists (
          select 1
          from public.user_profiles as professional_profile
          where professional_profile.user_id = target_user_id
            and professional_profile.tipo_usuario in ('corretor', 'imobiliaria')
        )
        or exists (
          select 1
          from public.user_profiles as profile
          join public.user_subscriptions as subscription on subscription.user_id = profile.user_id
          join public.billing_plans as plan on plan.id = subscription.plan_id
          where profile.user_id = target_user_id
            and profile.tipo_usuario in ('corretor', 'imobiliaria')
            and subscription.status = 'active'
            and subscription.current_period_ends_at > now()
            and plan.active
            and plan.account_type = profile.tipo_usuario
            and (
              select count(*)
              from public.listings as earlier_listing
              where earlier_listing.user_id = target_listing.user_id
                and earlier_listing.status = 'aprovado'
                and (earlier_listing.created_at, earlier_listing.id)
                  <= (target_listing.created_at, target_listing.id)
            ) <= plan.active_listing_limit
        )
      )
  );
$$;

revoke all on function public.is_professional_listing_public(uuid, bigint) from public;
grant execute on function public.is_professional_listing_public(uuid, bigint) to anon, authenticated;

create or replace function public.enforce_professional_subscription_limits()
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  subscription_row record;
  listing_row record;
  active_count integer;
begin
  update public.user_subscriptions as subscription
  set status = 'suspended',
      updated_at = now()
  from public.billing_plans as plan
  where plan.id = subscription.plan_id
    and not plan.active
    and subscription.status = 'active';

  update public.user_subscriptions
  set status = 'past_due',
      updated_at = now()
  where status = 'active'
    and current_period_ends_at <= now();

  update public.listings as listing
  set status = 'pausado',
      subscription_paused_at = coalesce(listing.subscription_paused_at, now()),
      subscription_pause_reason = case
        when subscription.status = 'suspended' then 'subscription_suspended'
        when subscription.status = 'past_due'
          or subscription.current_period_ends_at <= now() then 'subscription_expired'
        else 'subscription_inactive'
      end,
      destaque_home = false,
      ordem_destaque = null
  from public.user_profiles as profile
  left join public.user_subscriptions as subscription on subscription.user_id = profile.user_id
  where listing.user_id = profile.user_id
    and profile.tipo_usuario in ('corretor', 'imobiliaria')
    and listing.status = 'aprovado'
    and not public.is_professional_subscription_active(profile.user_id);

  for subscription_row in
    select subscription.user_id, plan.active_listing_limit
    from public.user_subscriptions as subscription
    join public.billing_plans as plan on plan.id = subscription.plan_id
    join public.user_profiles as profile on profile.user_id = subscription.user_id
    where profile.tipo_usuario in ('corretor', 'imobiliaria')
      and subscription.status = 'active'
      and subscription.current_period_ends_at > now()
      and plan.active
      and plan.account_type = profile.tipo_usuario
  loop
    select count(*)::integer into active_count
    from public.listings
    where user_id = subscription_row.user_id
      and status = 'aprovado';

    for listing_row in
      select id
      from public.listings
      where user_id = subscription_row.user_id
        and status = 'pausado'
        and subscription_pause_reason is not null
      order by created_at, id
    loop
      exit when active_count >= subscription_row.active_listing_limit;

      update public.listings
      set status = 'aprovado',
          subscription_paused_at = null,
          subscription_pause_reason = null
      where id = listing_row.id;
      active_count := active_count + 1;
    end loop;
  end loop;

  with ranked_listings as (
    select listing.id,
      plan.active_listing_limit,
      row_number() over (
        partition by listing.user_id
        order by listing.created_at, listing.id
      ) as listing_rank
    from public.listings as listing
    join public.user_subscriptions as subscription on subscription.user_id = listing.user_id
    join public.billing_plans as plan on plan.id = subscription.plan_id
    join public.user_profiles as profile on profile.user_id = subscription.user_id
    where profile.tipo_usuario in ('corretor', 'imobiliaria')
      and subscription.status = 'active'
      and subscription.current_period_ends_at > now()
      and plan.active
      and plan.account_type = profile.tipo_usuario
      and listing.status = 'aprovado'
  )
  update public.listings as listing
  set status = 'pausado',
      subscription_paused_at = now(),
      subscription_pause_reason = 'listing_limit_exceeded',
      destaque_home = false,
      ordem_destaque = null
  from ranked_listings as ranked
  where listing.id = ranked.id
    and ranked.listing_rank > ranked.active_listing_limit;

  with ranked_features as (
    select listing.id,
      plan.featured_listing_limit,
      row_number() over (
        partition by listing.user_id
        order by listing.ordem_destaque nulls last, listing.created_at, listing.id
      ) as feature_rank
    from public.listings as listing
    join public.user_subscriptions as subscription on subscription.user_id = listing.user_id
    join public.billing_plans as plan on plan.id = subscription.plan_id
    join public.user_profiles as profile on profile.user_id = subscription.user_id
    where profile.tipo_usuario in ('corretor', 'imobiliaria')
      and subscription.status = 'active'
      and subscription.current_period_ends_at > now()
      and plan.active
      and plan.account_type = profile.tipo_usuario
      and listing.status = 'aprovado'
      and listing.destaque_home
  )
  update public.listings as listing
  set destaque_home = false,
      ordem_destaque = null
  from ranked_features as ranked
  where listing.id = ranked.id
    and ranked.feature_rank > ranked.featured_listing_limit;
end;
$$;

revoke all on function public.enforce_professional_subscription_limits() from public, anon, authenticated;
grant execute on function public.enforce_professional_subscription_limits() to service_role;

create or replace function public.apply_listing_billing_rules()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  owner_type text;
  claimed_user_id uuid;
  assigned_plan_limit integer;
  active_listing_count integer;
  billing_action text := current_setting('app.billing_action', true);
begin
  select profile.tipo_usuario
  into owner_type
  from public.user_profiles as profile
  where profile.user_id = new.user_id;

  if tg_op = 'INSERT' then
    new.billing_status := 'isento';

    if owner_type = 'pessoa_fisica' then
      insert into public.individual_listing_entitlements (user_id, free_listing_id)
      values (new.user_id, new.id)
      on conflict (user_id) do nothing
      returning user_id into claimed_user_id;

      if claimed_user_id is null then
        new.billing_status := 'pendente_pagamento';
      end if;
    end if;
  elsif new.billing_status is distinct from old.billing_status
    and coalesce(billing_action, '') not in ('payment_requested', 'payment_confirmed', 'admin_grant') then
    raise exception 'O estado de cobrança só pode ser alterado por uma operação autorizada.'
      using errcode = '42501';
  end if;

  if new.status = 'aprovado'
    and (tg_op = 'INSERT' or old.status is distinct from 'aprovado') then
    if owner_type = 'pessoa_fisica' then
      if new.billing_status not in ('isento', 'pago', 'cortesia_admin') then
        raise exception 'O anúncio está pendente de pagamento e não pode ser publicado.'
          using errcode = '42501';
      end if;
    elsif owner_type in ('corretor', 'imobiliaria') then
      perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));

      select plan.active_listing_limit
      into assigned_plan_limit
      from public.user_subscriptions as subscription
      join public.billing_plans as plan on plan.id = subscription.plan_id
      where subscription.user_id = new.user_id
        and subscription.status = 'active'
        and subscription.current_period_ends_at > now()
        and plan.active
        and plan.account_type = owner_type;

      if assigned_plan_limit is null then
        raise exception 'Atribua um plano profissional válido antes de aprovar anúncios.'
          using errcode = '23514';
      end if;

      select count(*)::integer
      into active_listing_count
      from public.listings as listing
      where listing.user_id = new.user_id
        and listing.id is distinct from new.id
        and listing.status = 'aprovado';

      if active_listing_count >= assigned_plan_limit then
        raise exception 'O limite do plano foi atingido (% anúncios ativos).', assigned_plan_limit
          using errcode = '23514';
      end if;
    end if;
  end if;

  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    if new.status = 'aprovado' then
      new.subscription_paused_at := null;
      new.subscription_pause_reason := null;
    elsif new.subscription_pause_reason is null then
      new.subscription_paused_at := null;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists listings_apply_billing_rules on public.listings;
create trigger listings_apply_billing_rules
before insert or update of status, billing_status
on public.listings
for each row execute function public.apply_listing_billing_rules();

create or replace function public.enforce_professional_feature_limit()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  owner_type text;
  featured_limit integer;
  current_feature_count integer;
begin
  if not new.destaque_home
    or (tg_op = 'UPDATE' and old.destaque_home) then
    return new;
  end if;

  select tipo_usuario into owner_type
  from public.user_profiles
  where user_id = new.user_id;

  if owner_type is distinct from 'corretor'
    and owner_type is distinct from 'imobiliaria' then
    return new;
  end if;

  if new.status is distinct from 'aprovado' then
    raise exception 'Somente anúncios ativos podem receber destaque.'
      using errcode = '23514';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(new.user_id::text, 0));

  select plan.featured_listing_limit into featured_limit
  from public.user_subscriptions as subscription
  join public.billing_plans as plan on plan.id = subscription.plan_id
  where subscription.user_id = new.user_id
    and subscription.status = 'active'
    and subscription.current_period_ends_at > now()
    and plan.active
    and plan.account_type = owner_type;

  if featured_limit is null then
    raise exception 'É necessário ter um plano profissional válido para destacar anúncios.'
      using errcode = '23514';
  end if;

  select count(*)::integer into current_feature_count
  from public.listings
  where user_id = new.user_id
    and status = 'aprovado'
    and destaque_home
    and id is distinct from new.id;

  if current_feature_count >= featured_limit then
    raise exception 'O limite de destaques do plano foi atingido (%).', featured_limit
      using errcode = '23514';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_professional_feature_limit() from public, anon, authenticated;
drop trigger if exists listings_enforce_professional_feature_limit on public.listings;
create trigger listings_enforce_professional_feature_limit
before insert or update of destaque_home, user_id
on public.listings
for each row execute function public.enforce_professional_feature_limit();

create or replace function public.sync_professional_plan_limits()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.enforce_professional_subscription_limits();
  return new;
end;
$$;

revoke all on function public.sync_professional_plan_limits() from public, anon, authenticated;
drop trigger if exists billing_plans_sync_professional_limits on public.billing_plans;
create trigger billing_plans_sync_professional_limits
after update of active, active_listing_limit, featured_listing_limit, validity_days, plan_kind
on public.billing_plans
for each row execute function public.sync_professional_plan_limits();

create or replace function public.assign_professional_plan(
  target_user_id uuid,
  target_plan_id text,
  activate_without_charge boolean default true
)
returns public.user_subscriptions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  owner_type text;
  selected_plan public.billing_plans;
  existing_subscription public.user_subscriptions;
  result public.user_subscriptions;
begin
  if not public.is_admin() then
    raise exception 'Somente administradores podem atribuir planos.'
      using errcode = '42501';
  end if;

  select tipo_usuario into owner_type
  from public.user_profiles
  where user_id = target_user_id;

  select * into selected_plan
  from public.billing_plans
  where id = target_plan_id and active;

  if selected_plan.id is null or selected_plan.account_type is distinct from owner_type then
    raise exception 'O plano selecionado não corresponde ao tipo de conta profissional.'
      using errcode = '23514';
  end if;

  if activate_without_charge and selected_plan.plan_kind = 'paid' then
    raise exception 'Planos pagos devem ser ativados após a confirmação do pagamento. Use um plano teste/cortesia para liberar sem cobrança.'
      using errcode = '23514';
  end if;

  if exists (
    select 1
    from public.billing_transactions
    where user_id = target_user_id
      and transaction_type = 'subscription'
      and status in ('pendente_pagamento', 'aguardando_confirmacao')
  ) then
    raise exception 'Resolva o pagamento pendente antes de alterar ou liberar outro plano.'
      using errcode = '23514';
  end if;

  select * into existing_subscription
  from public.user_subscriptions
  where user_id = target_user_id
  for update;

  if activate_without_charge then
    insert into public.user_subscriptions (
      user_id, plan_id, pending_plan_id, status, payment_status,
      assigned_by, assigned_at, current_period_starts_at, current_period_ends_at
    )
    values (
      target_user_id, target_plan_id, null, 'active', 'cortesia_admin',
      auth.uid(), now(), now(), now() + make_interval(days => selected_plan.validity_days)
    )
    on conflict (user_id) do update
    set plan_id = excluded.plan_id,
        pending_plan_id = null,
        status = 'active',
        payment_status = 'cortesia_admin',
        assigned_by = auth.uid(),
        assigned_at = now(),
        current_period_starts_at = now(),
        current_period_ends_at = excluded.current_period_ends_at,
        updated_at = now()
    returning * into result;
  else
    insert into public.user_subscriptions (
      user_id, plan_id, pending_plan_id, status, payment_status, assigned_by, assigned_at
    )
    values (
      target_user_id,
      case when existing_subscription.status = 'active'
        and existing_subscription.current_period_ends_at > now()
        then existing_subscription.plan_id else null end,
      target_plan_id,
      case when existing_subscription.status = 'active'
        and existing_subscription.current_period_ends_at > now()
        then 'active' else 'pending_payment' end,
      'pendente_pagamento',
      auth.uid(),
      now()
    )
    on conflict (user_id) do update
    set plan_id = case when public.is_professional_subscription_active(target_user_id)
          then public.user_subscriptions.plan_id else null end,
        pending_plan_id = target_plan_id,
        status = case when public.is_professional_subscription_active(target_user_id)
          then 'active' else 'pending_payment' end,
        payment_status = 'pendente_pagamento',
        assigned_by = auth.uid(),
        assigned_at = now(),
        current_period_starts_at = case when public.is_professional_subscription_active(target_user_id)
          then public.user_subscriptions.current_period_starts_at else null end,
        current_period_ends_at = case when public.is_professional_subscription_active(target_user_id)
          then public.user_subscriptions.current_period_ends_at else null end,
        updated_at = now()
    returning * into result;
  end if;

  perform public.enforce_professional_subscription_limits();
  return result;
end;
$$;

revoke all on function public.assign_professional_plan(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.assign_professional_plan(uuid, text, boolean) to authenticated;

create or replace function public.suspend_professional_subscription(target_user_id uuid)
returns public.user_subscriptions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  result public.user_subscriptions;
begin
  if not public.is_admin() then
    raise exception 'Somente administradores podem suspender assinaturas.'
      using errcode = '42501';
  end if;

  if exists (
    select 1
    from public.billing_transactions
    where user_id = target_user_id
      and transaction_type = 'subscription'
      and status in ('pendente_pagamento', 'aguardando_confirmacao')
  ) then
    raise exception 'Resolva ou cancele o pagamento pendente antes de suspender esta assinatura.'
      using errcode = '23514';
  end if;

  update public.user_subscriptions
  set status = 'suspended',
      pending_plan_id = null,
      assigned_by = auth.uid(),
      assigned_at = now(),
      updated_at = now()
  where user_id = target_user_id
  returning * into result;

  if result.user_id is null then
    raise exception 'Não há assinatura para suspender.'
      using errcode = 'P0002';
  end if;

  perform public.enforce_professional_subscription_limits();
  return result;
end;
$$;

revoke all on function public.suspend_professional_subscription(uuid) from public, anon, authenticated;
grant execute on function public.suspend_professional_subscription(uuid) to authenticated;

create or replace function public.update_professional_billing_plan_configuration(
  target_plan_id text,
  target_name text,
  target_plan_kind text,
  target_active_listing_limit integer,
  target_featured_listing_limit integer,
  target_validity_days integer,
  target_monthly_price_cents integer,
  target_suggested_monthly_price_cents integer,
  target_verified_badge boolean,
  target_active boolean
)
returns public.billing_plans
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  result public.billing_plans;
begin
  if not public.is_admin() then
    raise exception 'Somente administradores podem configurar planos.'
      using errcode = '42501';
  end if;

  if nullif(btrim(target_name), '') is null
    or target_plan_kind not in ('paid', 'trial', 'courtesy')
    or target_active_listing_limit < 1
    or target_featured_listing_limit < 0
    or target_validity_days < 1
    or (target_monthly_price_cents is not null and target_monthly_price_cents < 0)
    or (target_suggested_monthly_price_cents is not null and target_suggested_monthly_price_cents < 0)
    or target_verified_badge is null then
    raise exception 'Confira o nome, tipo, limites, validade e preço do plano.'
      using errcode = '23514';
  end if;

  update public.billing_plans
  set name = btrim(target_name),
      plan_kind = target_plan_kind,
      active_listing_limit = target_active_listing_limit,
      featured_listing_limit = target_featured_listing_limit,
      validity_days = target_validity_days,
      monthly_price_cents = target_monthly_price_cents,
      suggested_monthly_price_cents = target_suggested_monthly_price_cents,
      verified_badge = target_verified_badge,
      active = target_active,
      updated_at = now()
  where id = target_plan_id
  returning * into result;

  if result.id is null then
    raise exception 'O plano selecionado não foi encontrado.'
      using errcode = 'P0002';
  end if;

  perform public.enforce_professional_subscription_limits();
  return result;
end;
$$;

revoke all on function public.update_professional_billing_plan_configuration(text, text, text, integer, integer, integer, integer, integer, boolean, boolean)
  from public, anon, authenticated;
grant execute on function public.update_professional_billing_plan_configuration(text, text, text, integer, integer, integer, integer, integer, boolean, boolean)
  to authenticated;

create or replace function public.request_professional_subscription_payment(target_plan_id text)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  caller_id uuid := auth.uid();
  owner_type text;
  selected_plan public.billing_plans;
  subscription_row public.user_subscriptions;
  transaction_id uuid;
  existing_transaction public.billing_transactions;
begin
  if caller_id is null then
    raise exception 'Entre na sua conta para assinar ou renovar um plano.'
      using errcode = '42501';
  end if;

  select tipo_usuario into owner_type
  from public.user_profiles
  where user_id = caller_id;

  select * into selected_plan
  from public.billing_plans
  where id = target_plan_id
    and active
    and plan_kind = 'paid'
    and account_type = owner_type;

  if selected_plan.id is null then
    raise exception 'O plano não está disponível para este tipo de conta.'
      using errcode = '23514';
  end if;
  if selected_plan.monthly_price_cents is null or selected_plan.monthly_price_cents <= 0 then
    raise exception 'O preço deste plano ainda não foi configurado.'
      using errcode = '23514';
  end if;

  select * into subscription_row
  from public.user_subscriptions
  where user_id = caller_id
  for update;

  select * into existing_transaction
  from public.billing_transactions
  where user_id = caller_id
    and transaction_type = 'subscription'
    and status in ('pendente_pagamento', 'aguardando_confirmacao')
  order by created_at desc
  limit 1
  for update;

  if existing_transaction.id is not null then
    if existing_transaction.plan_id is distinct from target_plan_id then
      raise exception 'Já existe um pagamento pendente para outro plano. Retome ou finalize esse pagamento antes de escolher outro.'
        using errcode = '23514';
    end if;
    return existing_transaction.id;
  end if;

  if subscription_row.user_id is null then
    insert into public.user_subscriptions (
      user_id, plan_id, pending_plan_id, status, payment_status
    )
    values (caller_id, null, target_plan_id, 'pending_payment', 'pendente_pagamento')
    returning * into subscription_row;
  else
    update public.user_subscriptions
    set pending_plan_id = target_plan_id,
        status = case
          when public.is_professional_subscription_active(caller_id) then 'active'
          else 'pending_payment'
        end,
        payment_status = 'pendente_pagamento',
        updated_at = now()
    where user_id = caller_id
    returning * into subscription_row;
  end if;

  insert into public.billing_transactions (
    user_id, plan_id, transaction_type, amount_cents, currency, status, idempotency_key
  )
  values (
    caller_id,
    target_plan_id,
    'subscription',
    selected_plan.monthly_price_cents,
    'BRL',
    'pendente_pagamento',
    'professional-subscription:' || caller_id::text || ':' || target_plan_id || ':' || gen_random_uuid()::text
  )
  returning id into transaction_id;

  return transaction_id;
end;
$$;

revoke all on function public.request_professional_subscription_payment(text) from public, anon, authenticated;
grant execute on function public.request_professional_subscription_payment(text) to authenticated;

alter table public.billing_transactions
  drop constraint if exists billing_transactions_payment_method_check;
alter table public.billing_transactions
  add constraint billing_transactions_payment_method_check
    check (payment_method is null or payment_method in ('pix', 'credit_card', 'other'));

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
  period_start timestamptz;
  period_end timestamptz;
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

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
  for update;

  if target_transaction.id is null then
    raise exception 'Transação de cobrança não encontrada.'
      using errcode = 'P0002';
  end if;
  if target_transaction.transaction_type in ('individual_listing', 'individual_reactivation')
    and selected_payment_method not in ('pix', 'credit_card') then
    raise exception 'O anúncio individual aceita somente Pix ou cartão de crédito.'
      using errcode = '23514';
  end if;
  if target_transaction.status = 'pago' then
    if target_transaction.provider_payment_id = external_payment_id then return; end if;
    raise exception 'A transação já foi confirmada com outro identificador.'
      using errcode = '23514';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'A transação não está aguardando confirmação.'
      using errcode = '23514';
  end if;

  if target_transaction.transaction_type = 'subscription' then
    select * into selected_plan
    from public.billing_plans
    where id = target_transaction.plan_id
      and active;
    if selected_plan.id is null then
      raise exception 'O plano associado ao pagamento não está mais ativo.'
        using errcode = '23514';
    end if;

    select * into current_subscription
    from public.user_subscriptions
    where user_id = target_transaction.user_id
    for update;
    if current_subscription.user_id is null
      or current_subscription.pending_plan_id is distinct from target_transaction.plan_id then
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
        status = case
          when target_transaction.transaction_type = 'individual_reactivation' then 'aprovado'
          else status
        end,
        individual_validity_started_at = case
          when target_transaction.transaction_type = 'individual_reactivation' then now()
          else individual_validity_started_at
        end
    where id = target_transaction.listing_id;
  elsif target_transaction.transaction_type = 'subscription' then
    period_start := case
      when current_subscription.plan_id = target_transaction.plan_id
        and current_subscription.current_period_ends_at > now()
        then current_subscription.current_period_starts_at
      else now()
    end;
    period_end := case
      when current_subscription.plan_id = target_transaction.plan_id
        and current_subscription.current_period_ends_at > now()
        then current_subscription.current_period_ends_at + make_interval(days => selected_plan.validity_days)
      else now() + make_interval(days => selected_plan.validity_days)
    end;

    update public.user_subscriptions
    set plan_id = target_transaction.plan_id,
        pending_plan_id = null,
        status = 'active',
        payment_status = 'pago',
        current_period_starts_at = period_start,
        current_period_ends_at = period_end,
        updated_at = now()
    where user_id = target_transaction.user_id;

    perform public.enforce_professional_subscription_limits();
  end if;
end;
$$;

revoke all on function public.confirm_listing_billing_transaction(uuid, text, text) from public, anon, authenticated;
grant execute on function public.confirm_listing_billing_transaction(uuid, text, text) to service_role;

drop policy if exists "Anyone can read published listings" on public.listings;
create policy "Anyone can read published listings"
on public.listings for select to anon, authenticated
using (
  (
    status = 'aprovado'
    and billing_status in ('isento', 'pago', 'cortesia_admin')
    and (
      individual_validity_started_at is null
      or individual_validity_started_at > now() - interval '30 days'
    )
    and public.is_professional_listing_public(listings.user_id, listings.id)
  )
  or auth.uid() = user_id
  or public.is_admin()
);

drop policy if exists "Professionals can view eligible billing plans" on public.billing_plans;
create policy "Professionals can view eligible billing plans"
on public.billing_plans for select to authenticated
using (
  (
    active
    and exists (
      select 1
      from public.user_profiles as profile
      where profile.user_id = auth.uid()
        and profile.tipo_usuario = billing_plans.account_type
    )
  )
  or exists (
    select 1
    from public.user_subscriptions as subscription
    where subscription.user_id = auth.uid()
      and (
        subscription.plan_id = billing_plans.id
        or subscription.pending_plan_id = billing_plans.id
      )
  )
);

do $$
begin
  perform cron.unschedule(jobid)
  from cron.job
  where jobname = 'morafacil-professional-subscription-limits';

  perform cron.schedule(
    'morafacil-professional-subscription-limits',
    '*/15 * * * *',
    'select public.enforce_professional_subscription_limits();'
  );
end;
$$;

select public.enforce_professional_subscription_limits();

commit;
