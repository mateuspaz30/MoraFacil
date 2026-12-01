begin;

create or replace function public.mark_individual_listing_pix_expired(
  target_transaction_id uuid,
  target_payment_id text,
  target_payment_status text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A expiração Pix só pode ser registrada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(target_payment_id), '') is null
    or target_payment_id !~ '^[0-9]+$'
    or target_payment_status is null
    or target_payment_status not in ('cancelled', 'canceled', 'rejected') then
    raise exception 'O resultado de expiração Pix é inválido.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and transaction_type in ('individual_listing', 'individual_reactivation')
  for update;

  if target_transaction.id is null
    or target_transaction.status = 'pago'
    or target_transaction.status = 'cancelado' then
    return false;
  end if;
  if target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method <> 'pix'
    or target_transaction.amount_cents <> 490
    or target_transaction.currency <> 'BRL'
    or target_transaction.metadata ->> 'pix_payment_id' is distinct from target_payment_id
    or nullif(target_transaction.metadata ->> 'pix_expires_at', '') is null
    or nullif(target_transaction.metadata ->> 'pix_expires_at', '')::timestamptz > now()
    or (target_transaction.listing_id is not null and not exists (
      select 1
      from public.listings
      where id = target_transaction.listing_id
        and user_id = target_transaction.user_id
        and billing_status = 'aguardando_confirmacao'
    )) then
    raise exception 'A transação não corresponde a um Pix individual expirado.'
      using errcode = '23514';
  end if;

  if nullif(target_transaction.metadata ->> 'pix_attempt_started_at', '')::timestamptz
    > nullif(target_transaction.metadata ->> 'pix_expires_at', '')::timestamptz then
    return false;
  end if;

  update public.billing_transactions
  set status = 'pendente_pagamento',
      payment_method = null,
      provider = null,
      metadata = (coalesce(metadata, '{}'::jsonb)
        - 'requested_payment_method'
        - 'pix_payment_id'
        - 'pix_qr_code'
        - 'pix_qr_code_base64'
        - 'pix_expires_at'
        - 'pix_attempt_key'
        - 'pix_attempt_started_at')
        || jsonb_build_object(
          'last_expired_pix_payment_id', target_payment_id,
          'last_expired_pix_status', target_payment_status,
          'last_expired_pix_at', now()
        ),
      updated_at = now()
  where id = target_transaction.id;

  perform set_config('app.billing_action', 'payment_requested', true);
  update public.listings
  set billing_status = 'pendente_pagamento'
  where id = target_transaction.listing_id
    and user_id = target_transaction.user_id
    and billing_status = 'aguardando_confirmacao';

  return true;
end;
$$;

revoke all on function public.mark_individual_listing_pix_expired(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.mark_individual_listing_pix_expired(uuid, text, text)
  to service_role;

create or replace function public.release_expired_legacy_individual_listing_checkout(
  target_transaction_id uuid,
  target_preference_id text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A preferência antiga só pode ser liberada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(target_preference_id), '') is null then
    raise exception 'A preferência antiga exige um identificador válido.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and transaction_type in ('individual_listing', 'individual_reactivation')
  for update;

  if target_transaction.id is null
    or target_transaction.status = 'pago'
    or target_transaction.status = 'cancelado' then
    return false;
  end if;
  if target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method is null
    or target_transaction.payment_method not in ('pix', 'credit_card')
    or target_transaction.amount_cents <> 490
    or target_transaction.currency <> 'BRL'
    or target_transaction.metadata ->> 'provider_preference_id' is distinct from target_preference_id
    or target_transaction.created_at > now() - interval '5 minutes'
    or (target_transaction.listing_id is not null and not exists (
      select 1
      from public.listings
      where id = target_transaction.listing_id
        and user_id = target_transaction.user_id
        and billing_status = 'aguardando_confirmacao'
    )) then
    raise exception 'A transação não corresponde a um checkout individual antigo sem pagamento.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'pendente_pagamento',
      payment_method = null,
      provider = null,
      metadata = (coalesce(metadata, '{}'::jsonb)
        - 'provider_preference_id'
        - 'checkout_url'
        - 'checkout_configuration_version'
        - 'requested_payment_method')
        || jsonb_build_object(
          'expired_legacy_preference_id', target_preference_id,
          'expired_legacy_preference_at', now()
        ),
      updated_at = now()
  where id = target_transaction.id;

  if target_transaction.listing_id is not null then
    perform set_config('app.billing_action', 'payment_requested', true);
    update public.listings
    set billing_status = 'pendente_pagamento'
    where id = target_transaction.listing_id
      and user_id = target_transaction.user_id
      and billing_status = 'aguardando_confirmacao';
  end if;

  return true;
end;
$$;

revoke all on function public.release_expired_legacy_individual_listing_checkout(uuid, text)
  from public, anon, authenticated;
grant execute on function public.release_expired_legacy_individual_listing_checkout(uuid, text)
  to service_role;

commit;
