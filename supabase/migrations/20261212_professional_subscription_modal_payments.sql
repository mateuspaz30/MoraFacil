begin;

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
        and plan.monthly_price_cents = target_transaction.amount_cents
    ) then
    raise exception 'A transação não corresponde a uma assinatura válida aguardando pagamento.'
      using errcode = '23514';
  end if;

  select * into target_subscription
  from public.user_subscriptions
  where user_id = target_transaction.user_id
  for update;
  if target_subscription.user_id is null
    or target_subscription.pending_plan_id is distinct from target_plan_id then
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

create or replace function public.record_professional_subscription_card_attempt(
  target_transaction_id uuid,
  target_plan_id text,
  target_attempt_key uuid,
  external_payment_id text,
  external_payment_status text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_metadata jsonb;
  local_status text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'O registro do pagamento só pode ser feito pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if target_attempt_key is null
    or nullif(btrim(external_payment_id), '') is null
    or external_payment_id !~ '^[0-9]+$'
    or external_payment_status is null
    or external_payment_status not in ('pending', 'in_process', 'approved', 'rejected', 'cancelled') then
    raise exception 'Os dados do pagamento com cartão são inválidos.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and plan_id = target_plan_id
    and transaction_type = 'subscription'
  for update;

  if target_transaction.id is null or target_transaction.currency <> 'BRL' then
    raise exception 'A transação não corresponde ao pagamento de assinatura.'
      using errcode = '23514';
  end if;
  if target_transaction.status = 'pago' then
    if target_transaction.provider_payment_id = external_payment_id then return; end if;
    raise exception 'A transação já foi confirmada com outro pagamento.'
      using errcode = '23514';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or target_transaction.payment_method <> 'credit_card'
    or target_transaction.metadata ->> 'card_payment_attempt_key' is distinct from target_attempt_key::text then
    raise exception 'A tentativa de cartão mudou ou a transação não está aguardando pagamento.'
      using errcode = '23514';
  end if;
  if not exists (
    select 1
    from public.user_subscriptions
    where user_id = target_transaction.user_id
      and pending_plan_id = target_plan_id
  ) then
    raise exception 'A assinatura não corresponde ao pagamento pendente.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  local_status := case
    when external_payment_status in ('rejected', 'cancelled') then 'pendente_pagamento'
    else 'aguardando_confirmacao'
  end;
  update public.billing_transactions
  set status = local_status,
      payment_method = case when local_status = 'pendente_pagamento' then null else 'credit_card' end,
      provider = 'mercado_pago',
      metadata = target_metadata || jsonb_build_object(
        'requested_payment_method', 'credit_card',
        'card_payment_id', external_payment_id,
        'card_payment_status', external_payment_status
      ),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.record_professional_subscription_card_attempt(uuid, text, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.record_professional_subscription_card_attempt(uuid, text, uuid, text, text)
  to service_role;

create or replace function public.release_professional_subscription_card_attempt(
  target_transaction_id uuid,
  target_plan_id text,
  target_attempt_key uuid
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
    raise exception 'A tentativa só pode ser liberada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and plan_id = target_plan_id
    and transaction_type = 'subscription'
  for update;

  if target_transaction.id is null
    or target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method <> 'credit_card'
    or target_transaction.metadata ->> 'card_payment_attempt_key' is distinct from target_attempt_key::text
    or target_transaction.metadata ? 'card_payment_id'
    or not exists (
      select 1
      from public.user_subscriptions
      where user_id = target_transaction.user_id
        and pending_plan_id = target_plan_id
    ) then
    raise exception 'A tentativa de cartão não pode ser liberada.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'pendente_pagamento',
      payment_method = null,
      provider = null,
      metadata = metadata
        - 'requested_payment_method'
        - 'card_payment_attempt_key'
        - 'card_payment_attempt_started_at'
        - 'card_payment_status',
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.release_professional_subscription_card_attempt(uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.release_professional_subscription_card_attempt(uuid, text, uuid)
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
  target_metadata jsonb;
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

  if target_transaction.id is null
    or target_transaction.amount_cents <= 0
    or target_transaction.currency <> 'BRL'
    or not exists (
      select 1
      from public.billing_plans as plan
      where plan.id = target_plan_id
        and plan.active
        and plan.plan_kind = 'paid'
        and plan.monthly_price_cents = target_transaction.amount_cents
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
  if not exists (
    select 1
    from public.user_subscriptions
    where user_id = target_transaction.user_id
      and pending_plan_id = target_plan_id
  ) then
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

create or replace function public.record_professional_subscription_pix_payment(
  target_transaction_id uuid,
  target_plan_id text,
  target_attempt_key uuid,
  external_payment_id text,
  pix_code text,
  pix_code_base64 text,
  pix_expiration timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_metadata jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'O registro do Pix só pode ser feito pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if target_attempt_key is null
    or nullif(btrim(external_payment_id), '') is null
    or external_payment_id !~ '^[0-9]+$'
    or nullif(btrim(pix_code), '') is null
    or nullif(btrim(pix_code_base64), '') is null
    or length(pix_code_base64) > 1000000
    or pix_expiration is null
    or pix_expiration <= now()
    or pix_expiration > now() + interval '31 minutes' then
    raise exception 'Os dados do pagamento Pix são inválidos ou expirados.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and plan_id = target_plan_id
    and transaction_type = 'subscription'
  for update;

  if target_transaction.id is null or target_transaction.currency <> 'BRL' then
    raise exception 'A transação não corresponde ao pagamento Pix.'
      using errcode = '23514';
  end if;
  if target_transaction.status = 'pago' then
    if target_transaction.provider_payment_id = external_payment_id then return; end if;
    raise exception 'A transação já foi confirmada com outro pagamento.'
      using errcode = '23514';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or target_transaction.payment_method <> 'pix'
    or target_transaction.metadata ->> 'pix_attempt_key' is distinct from target_attempt_key::text
    or not exists (
      select 1
      from public.user_subscriptions
      where user_id = target_transaction.user_id
        and pending_plan_id = target_plan_id
    ) then
    raise exception 'A tentativa Pix mudou ou a transação não está aguardando pagamento.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      provider = 'mercado_pago',
      payment_method = 'pix',
      metadata = target_metadata || jsonb_build_object(
        'requested_payment_method', 'pix',
        'pix_payment_id', external_payment_id,
        'pix_qr_code', pix_code,
        'pix_qr_code_base64', pix_code_base64,
        'pix_expires_at', pix_expiration
      ),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.record_professional_subscription_pix_payment(uuid, text, uuid, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_professional_subscription_pix_payment(uuid, text, uuid, text, text, text, timestamptz)
  to service_role;

commit;
