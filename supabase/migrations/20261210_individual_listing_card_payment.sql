begin;

create or replace function public.prepare_individual_listing_card_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
  requested_attempt_key uuid
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_listing public.listings;
  target_metadata jsonb;
  previous_attempt_key uuid;
  previous_payment_status text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A criação de pagamento com cartão só pode ser preparada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if requested_attempt_key is null then
    raise exception 'A tentativa com cartão exige uma chave de idempotência.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and listing_id = target_listing_id
  for update;

  if target_transaction.id is null
    or target_transaction.transaction_type not in ('individual_listing', 'individual_reactivation')
    or target_transaction.amount_cents <> 490
    or target_transaction.currency <> 'BRL' then
    raise exception 'A transação não corresponde a uma cobrança individual de cartão válida.'
      using errcode = '23514';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'A transação não está aguardando pagamento.'
      using errcode = '23514';
  end if;

  select * into target_listing
  from public.listings
  where id = target_listing_id
    and user_id = target_transaction.user_id
  for update;

  if target_listing.id is null
    or target_listing.billing_status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'O anúncio não corresponde à cobrança pendente.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if nullif(target_metadata ->> 'provider_preference_id', '') is not null
    or target_transaction.payment_method = 'pix'
    or target_metadata ? 'pix_payment_id'
    or target_metadata ? 'pix_attempt_key'
    or target_metadata ->> 'requested_payment_method' = 'pix' then
    raise exception 'Já existe uma tentativa externa ou Pix para esta cobrança. Conclua ou encerre essa tentativa antes de usar outro cartão.'
      using errcode = '23514';
  end if;

  previous_attempt_key := nullif(target_metadata ->> 'card_payment_attempt_key', '')::uuid;
  previous_payment_status := target_metadata ->> 'card_payment_status';
  if previous_attempt_key is not null
    and previous_attempt_key <> requested_attempt_key
    and previous_payment_status not in ('rejected', 'cancelled') then
    raise exception 'Já existe uma tentativa de cartão em processamento para esta cobrança.'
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

  perform set_config('app.billing_action', 'payment_requested', true);
  update public.listings
  set billing_status = 'aguardando_confirmacao'
  where id = target_listing.id;

  return requested_attempt_key;
end;
$$;

revoke all on function public.prepare_individual_listing_card_attempt(uuid, bigint, uuid)
  from public, anon, authenticated;
grant execute on function public.prepare_individual_listing_card_attempt(uuid, bigint, uuid)
  to service_role;

create or replace function public.record_individual_listing_card_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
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
    raise exception 'O registro do pagamento com cartão só pode ser feito pelo serviço de cobrança.'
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
    and listing_id = target_listing_id
  for update;

  if target_transaction.id is null
    or target_transaction.transaction_type not in ('individual_listing', 'individual_reactivation')
    or target_transaction.amount_cents <> 490
    or target_transaction.currency <> 'BRL' then
    raise exception 'A transação não corresponde ao pagamento com cartão.'
      using errcode = '23514';
  end if;
  if target_transaction.status = 'pago' then
    if target_transaction.provider_payment_id = external_payment_id then return; end if;
    raise exception 'A transação já foi confirmada com outro pagamento.'
      using errcode = '23514';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or target_transaction.metadata ->> 'card_payment_attempt_key' is distinct from target_attempt_key::text then
    raise exception 'A tentativa de cartão mudou ou a transação não está aguardando pagamento.'
      using errcode = '23514';
  end if;
  if not exists (
    select 1
    from public.listings
    where id = target_listing_id
      and user_id = target_transaction.user_id
  ) then
    raise exception 'O anúncio não pertence à transação de cartão.'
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

  if local_status = 'pendente_pagamento' then
    perform set_config('app.billing_action', 'payment_requested', true);
    update public.listings
    set billing_status = 'pendente_pagamento'
    where id = target_listing_id
      and user_id = target_transaction.user_id;
  end if;
end;
$$;

revoke all on function public.record_individual_listing_card_attempt(uuid, bigint, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.record_individual_listing_card_attempt(uuid, bigint, uuid, text, text)
  to service_role;

create or replace function public.release_individual_listing_card_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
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
    raise exception 'A liberação da tentativa só pode ser feita pelo serviço de cobrança.'
      using errcode = '42501';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and listing_id = target_listing_id
  for update;

  if target_transaction.id is null
    or target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method <> 'credit_card'
    or target_transaction.metadata ->> 'card_payment_attempt_key' is distinct from target_attempt_key::text
    or target_transaction.metadata ? 'card_payment_id' then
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
        - 'card_payment_attempt_started_at',
      updated_at = now()
  where id = target_transaction.id;

  perform set_config('app.billing_action', 'payment_requested', true);
  update public.listings
  set billing_status = 'pendente_pagamento'
  where id = target_listing_id
    and user_id = target_transaction.user_id;
end;
$$;

revoke all on function public.release_individual_listing_card_attempt(uuid, bigint, uuid)
  from public, anon, authenticated;
grant execute on function public.release_individual_listing_card_attempt(uuid, bigint, uuid)
  to service_role;

commit;
