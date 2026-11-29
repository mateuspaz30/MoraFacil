begin;

create or replace function public.prepare_individual_listing_pix_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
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
  target_listing public.listings;
  target_metadata jsonb;
  current_payment_id text;
  current_qr_code text;
  current_qr_code_base64 text;
  current_expires_at timestamptz;
  current_attempt_key uuid;
  current_attempt_started_at timestamptz;
  selected_attempt_key uuid;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A criação de Pix só pode ser preparada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if requested_attempt_key is null then
    raise exception 'A tentativa Pix exige uma chave de idempotência.'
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
    raise exception 'A transação não corresponde a uma cobrança individual de Pix válida.'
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

  select * into target_listing
  from public.listings
  where id = target_listing_id
    and user_id = target_transaction.user_id
  for update;

  if target_listing.id is null then
    raise exception 'O anúncio não pertence à transação Pix.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  current_payment_id := nullif(target_metadata ->> 'pix_payment_id', '');
  current_qr_code := nullif(target_metadata ->> 'pix_qr_code', '');
  current_qr_code_base64 := nullif(target_metadata ->> 'pix_qr_code_base64', '');
  current_expires_at := nullif(target_metadata ->> 'pix_expires_at', '')::timestamptz;
  current_attempt_key := nullif(target_metadata ->> 'pix_attempt_key', '')::uuid;
  current_attempt_started_at := nullif(target_metadata ->> 'pix_attempt_started_at', '')::timestamptz;

  if current_payment_id is not null
    and current_qr_code is not null
    and current_qr_code_base64 is not null
    and current_expires_at > now() then
    return query select target_transaction.id, current_attempt_key, current_payment_id,
      current_qr_code, current_qr_code_base64, current_expires_at, false;
    return;
  end if;

  if current_payment_id is not null
    and current_expires_at is not null
    and current_attempt_started_at is not null
    and current_attempt_started_at > current_expires_at
    and current_attempt_key is not null then
    selected_attempt_key := current_attempt_key;
  elsif current_payment_id is null and current_attempt_key is not null then
    selected_attempt_key := current_attempt_key;
  else
    selected_attempt_key := requested_attempt_key;
  end if;

  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      payment_method = 'pix',
      provider = 'mercado_pago',
      metadata = target_metadata || jsonb_build_object(
        'requested_payment_method', 'pix',
        'pix_attempt_key', selected_attempt_key,
        'pix_attempt_started_at', case
          when selected_attempt_key = current_attempt_key then coalesce(current_attempt_started_at, now())
          else now()
        end
      ),
      updated_at = now()
  where id = target_transaction.id;

  perform set_config('app.billing_action', 'payment_requested', true);
  update public.listings
  set billing_status = 'aguardando_confirmacao'
  where id = target_listing.id;

  return query select target_transaction.id, selected_attempt_key, current_payment_id,
    null::text, null::text, current_expires_at, false;
end;
$$;

revoke all on function public.prepare_individual_listing_pix_attempt(uuid, bigint, uuid)
  from public, anon, authenticated;
grant execute on function public.prepare_individual_listing_pix_attempt(uuid, bigint, uuid)
  to service_role;

create or replace function public.record_individual_listing_pix_payment(
  target_transaction_id uuid,
  target_listing_id bigint,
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
    raise exception 'O registro de Pix só pode ser feito pelo serviço de cobrança.'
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
    and listing_id = target_listing_id
  for update;

  if target_transaction.id is null
    or target_transaction.transaction_type not in ('individual_listing', 'individual_reactivation')
    or target_transaction.amount_cents <> 490
    or target_transaction.currency <> 'BRL' then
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
    or target_transaction.metadata ->> 'pix_attempt_key' is distinct from target_attempt_key::text then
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

revoke all on function public.record_individual_listing_pix_payment(uuid, bigint, uuid, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_individual_listing_pix_payment(uuid, bigint, uuid, text, text, text, timestamptz)
  to service_role;

commit;
