begin;

alter table public.billing_plans
  add column if not exists quarterly_price_cents integer not null default 0,
  add column if not exists annual_price_cents integer not null default 0;

alter table public.billing_plans
  drop constraint if exists billing_plans_quarterly_price_check,
  drop constraint if exists billing_plans_annual_price_check,
  add constraint billing_plans_quarterly_price_check check (quarterly_price_cents >= 0),
  add constraint billing_plans_annual_price_check check (annual_price_cents >= 0);

update public.billing_plans
set quarterly_price_cents = case id
      when 'corretor-10' then 8000
      when 'corretor-25' then 16000
      when 'COR-03' then 27000
      when 'imobiliaria-50' then 37800
      when 'imobiliaria-120' then 62000
      when 'IMO-03' then 100000
      else 0
    end,
    annual_price_cents = case id
      when 'corretor-10' then 29000
      when 'corretor-25' then 58000
      when 'COR-03' then 96000
      when 'imobiliaria-50' then 134000
      when 'imobiliaria-120' then 220000
      when 'IMO-03' then 355000
      else 0
    end;

alter table public.user_subscriptions
  add column if not exists billing_period text not null default 'monthly',
  add column if not exists pending_billing_period text;

alter table public.user_subscriptions
  drop constraint if exists user_subscriptions_billing_period_check,
  drop constraint if exists user_subscriptions_pending_billing_period_check,
  add constraint user_subscriptions_billing_period_check
    check (billing_period in ('monthly', 'quarterly', 'annual')),
  add constraint user_subscriptions_pending_billing_period_check
    check (pending_billing_period is null or pending_billing_period in ('monthly', 'quarterly', 'annual'));

create or replace function public.professional_subscription_price_cents(
  target_plan_id text,
  target_billing_period text
)
returns integer
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select case target_billing_period
    when 'monthly' then plan.monthly_price_cents
    when 'quarterly' then plan.quarterly_price_cents
    when 'annual' then plan.annual_price_cents
    else null
  end
  from public.billing_plans as plan
  where plan.id = target_plan_id;
$$;

revoke all on function public.professional_subscription_price_cents(text, text)
  from public, anon, authenticated;

create or replace function public.request_professional_subscription_payment(
  target_plan_id text,
  target_billing_period text
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  caller_id uuid := auth.uid();
  owner_type text;
  selected_plan public.billing_plans;
  selected_price integer;
  subscription_row public.user_subscriptions;
  transaction_id uuid;
  existing_transaction public.billing_transactions;
begin
  if caller_id is null then
    raise exception 'Entre na sua conta para assinar ou renovar um plano.'
      using errcode = '42501';
  end if;
  if target_billing_period not in ('monthly', 'quarterly', 'annual') then
    raise exception 'A periodicidade selecionada é inválida.'
      using errcode = '23514';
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

  selected_price := public.professional_subscription_price_cents(target_plan_id, target_billing_period);
  if selected_price is null or selected_price <= 0 then
    raise exception 'O preço deste plano ainda não foi configurado para a periodicidade selecionada.'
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
    if existing_transaction.plan_id is distinct from target_plan_id
      or coalesce(existing_transaction.metadata ->> 'billing_period', 'monthly') <> target_billing_period then
      raise exception 'Já existe um pagamento pendente para outro plano ou periodicidade. Retome ou finalize esse pagamento antes de escolher outro.'
        using errcode = '23514';
    end if;
    return existing_transaction.id;
  end if;

  if subscription_row.user_id is null then
    insert into public.user_subscriptions (
      user_id, plan_id, pending_plan_id, billing_period, pending_billing_period, status, payment_status
    )
    values (caller_id, null, target_plan_id, 'monthly', target_billing_period, 'pending_payment', 'pendente_pagamento')
    returning * into subscription_row;
  else
    update public.user_subscriptions
    set pending_plan_id = target_plan_id,
        pending_billing_period = target_billing_period,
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
    user_id, plan_id, transaction_type, amount_cents, currency, status, idempotency_key, metadata
  )
  values (
    caller_id,
    target_plan_id,
    'subscription',
    selected_price,
    'BRL',
    'pendente_pagamento',
    'professional-subscription:' || caller_id::text || ':' || target_plan_id || ':' || gen_random_uuid()::text,
    jsonb_build_object('billing_period', target_billing_period)
  )
  returning id into transaction_id;

  return transaction_id;
end;
$$;

revoke all on function public.request_professional_subscription_payment(text, text)
  from public, anon, authenticated;
grant execute on function public.request_professional_subscription_payment(text, text) to authenticated;

create or replace function public.request_professional_subscription_payment(target_plan_id text)
returns uuid
language sql
security definer
set search_path = pg_catalog, public
as $$
  select public.request_professional_subscription_payment(target_plan_id, 'monthly');
$$;

revoke all on function public.request_professional_subscription_payment(text)
  from public, anon, authenticated;
grant execute on function public.request_professional_subscription_payment(text) to authenticated;

create or replace function public.prepare_professional_subscription_card_attempt(
  target_transaction_id uuid,
  target_plan_id text,
  requested_attempt_key uuid
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_subscription public.user_subscriptions;
  target_metadata jsonb;
  target_billing_period text;
  previous_attempt_key uuid;
  previous_payment_status text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A tentativa de cartão só pode ser preparada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if requested_attempt_key is null then
    raise exception 'A tentativa com cartão exige uma chave de idempotência.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and plan_id = target_plan_id
    and transaction_type = 'subscription'
  for update;

  target_billing_period := coalesce(target_transaction.metadata ->> 'billing_period', 'monthly');
  if target_transaction.id is null
    or target_transaction.amount_cents <= 0
    or target_transaction.currency <> 'BRL'
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or not exists (
      select 1
      from public.billing_plans as plan
      where plan.id = target_plan_id
        and plan.active
        and plan.plan_kind = 'paid'
        and plan.account_type in ('corretor', 'imobiliaria')
        and public.professional_subscription_price_cents(plan.id, target_billing_period) = target_transaction.amount_cents
    ) then
    raise exception 'A transação não corresponde a uma assinatura válida aguardando pagamento.'
      using errcode = '23514';
  end if;

  select * into target_subscription
  from public.user_subscriptions
  where user_id = target_transaction.user_id
  for update;
  if target_subscription.user_id is null
    or target_subscription.pending_plan_id is distinct from target_plan_id
    or coalesce(target_subscription.pending_billing_period, 'monthly') <> target_billing_period then
    raise exception 'A assinatura não corresponde ao pagamento pendente.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if nullif(target_metadata ->> 'provider_preference_id', '') is not null
    or target_transaction.payment_method = 'pix'
    or target_metadata ? 'pix_payment_id'
    or target_metadata ? 'pix_attempt_key'
    or target_metadata ->> 'requested_payment_method' = 'pix' then
    raise exception 'Já existe um checkout ou Pix pendente para esta assinatura.'
      using errcode = '23514';
  end if;

  previous_attempt_key := nullif(target_metadata ->> 'card_payment_attempt_key', '')::uuid;
  previous_payment_status := target_metadata ->> 'card_payment_status';
  if previous_attempt_key is not null
    and previous_attempt_key <> requested_attempt_key
    and coalesce(previous_payment_status, '') not in ('rejected', 'cancelled') then
    raise exception 'Já existe uma tentativa de cartão em processamento para esta assinatura.'
      using errcode = '23514';
  end if;
  if previous_attempt_key = requested_attempt_key
    and previous_payment_status in ('pending', 'in_process', 'approved') then
    return previous_attempt_key;
  end if;

  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      payment_method = 'credit_card',
      provider = 'mercado_pago',
      metadata = (target_metadata - 'card_payment_id' - 'card_payment_status')
        || jsonb_build_object(
          'requested_payment_method', 'credit_card',
          'card_payment_attempt_key', requested_attempt_key,
          'card_payment_attempt_started_at', now()
        ),
      updated_at = now()
  where id = target_transaction.id;

  return requested_attempt_key;
end;
$$;

revoke all on function public.prepare_professional_subscription_card_attempt(uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.prepare_professional_subscription_card_attempt(uuid, text, uuid)
  to service_role;

create or replace function public.prepare_professional_subscription_pix_attempt(
  target_transaction_id uuid,
  target_plan_id text,
  requested_attempt_key uuid
)
returns table (
  billing_transaction_id uuid,
  attempt_key uuid,
  previous_payment_id text,
  qr_code text,
  qr_code_base64 text,
  expires_at timestamptz,
  already_paid boolean
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_subscription public.user_subscriptions;
  target_metadata jsonb;
  target_billing_period text;
  current_payment_id text;
  current_qr_code text;
  current_qr_code_base64 text;
  current_expires_at timestamptz;
  current_attempt_key uuid;
  selected_attempt_key uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A tentativa Pix só pode ser preparada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if requested_attempt_key is null then
    raise exception 'A tentativa Pix exige uma chave de idempotência.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and plan_id = target_plan_id
    and transaction_type = 'subscription'
  for update;

  target_billing_period := coalesce(target_transaction.metadata ->> 'billing_period', 'monthly');
  if target_transaction.id is null
    or target_transaction.amount_cents <= 0
    or target_transaction.currency <> 'BRL'
    or not exists (
      select 1
      from public.billing_plans as plan
      where plan.id = target_plan_id
        and plan.active
        and plan.plan_kind = 'paid'
        and public.professional_subscription_price_cents(plan.id, target_billing_period) = target_transaction.amount_cents
    ) then
    raise exception 'A transação não corresponde a uma assinatura Pix válida.'
      using errcode = '23514';
  end if;
  if target_transaction.status = 'pago' then
    return query select target_transaction.id, null::uuid, null::text, null::text, null::text, null::timestamptz, true;
    return;
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'A transação não está aguardando pagamento.'
      using errcode = '23514';
  end if;

  select * into target_subscription
  from public.user_subscriptions
  where user_id = target_transaction.user_id
  for update;
  if target_subscription.user_id is null
    or target_subscription.pending_plan_id is distinct from target_plan_id
    or coalesce(target_subscription.pending_billing_period, 'monthly') <> target_billing_period then
    raise exception 'A assinatura não corresponde ao pagamento pendente.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if nullif(target_metadata ->> 'provider_preference_id', '') is not null
    or (target_transaction.payment_method = 'credit_card'
      and coalesce(target_metadata ->> 'card_payment_status', '') not in ('rejected', 'cancelled')) then
    raise exception 'Já existe um checkout ou cartão pendente para esta assinatura.'
      using errcode = '23514';
  end if;

  current_payment_id := nullif(target_metadata ->> 'pix_payment_id', '');
  current_qr_code := nullif(target_metadata ->> 'pix_qr_code', '');
  current_qr_code_base64 := nullif(target_metadata ->> 'pix_qr_code_base64', '');
  current_expires_at := nullif(target_metadata ->> 'pix_expires_at', '')::timestamptz;
  current_attempt_key := nullif(target_metadata ->> 'pix_attempt_key', '')::uuid;

  if current_payment_id is not null
    and current_qr_code is not null
    and current_qr_code_base64 is not null
    and current_expires_at > now() then
    return query select target_transaction.id, current_attempt_key, current_payment_id,
      current_qr_code, current_qr_code_base64, current_expires_at, false;
    return;
  end if;

  selected_attempt_key := case
    when current_payment_id is null and current_attempt_key is not null then current_attempt_key
    else requested_attempt_key
  end;
  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      payment_method = 'pix',
      provider = 'mercado_pago',
      metadata = (target_metadata - 'card_payment_attempt_key' - 'card_payment_attempt_started_at')
        || jsonb_build_object(
          'requested_payment_method', 'pix',
          'pix_attempt_key', selected_attempt_key,
          'pix_attempt_started_at', now()
        ),
      updated_at = now()
  where id = target_transaction.id;

  return query select target_transaction.id, selected_attempt_key, current_payment_id,
    null::text, null::text, current_expires_at, false;
end;
$$;

revoke all on function public.prepare_professional_subscription_pix_attempt(uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.prepare_professional_subscription_pix_attempt(uuid, text, uuid)
  to service_role;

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
    target_billing_period := coalesce(target_transaction.metadata ->> 'billing_period', 'monthly');
    target_period_days := case target_billing_period
      when 'monthly' then 30
      when 'quarterly' then 90
      when 'annual' then 365
      else null
    end;

    select * into selected_plan
    from public.billing_plans
    where id = target_transaction.plan_id
      and active;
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
        then current_subscription.current_period_ends_at + make_interval(days => target_period_days)
      else now() + make_interval(days => target_period_days)
    end;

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
  end if;
end;
$$;

revoke all on function public.confirm_listing_billing_transaction(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.confirm_listing_billing_transaction(uuid, text, text) to service_role;

commit;
