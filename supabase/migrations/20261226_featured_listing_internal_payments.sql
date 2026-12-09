begin;

create or replace function public.prepare_featured_listing_card_attempt(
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
    and listing_id = target_listing_id
    and transaction_type = 'featured_listing'
  for update;

  if target_transaction.id is null
    or target_transaction.amount_cents <> 1990
    or target_transaction.currency <> 'BRL'
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or (target_transaction.metadata ->> 'source') is distinct from 'purchase' then
    raise exception 'A transação não corresponde a um destaque avulso válido.'
      using errcode = '23514';
  end if;

  select * into target_listing
  from public.listings
  where id = target_listing_id
    and user_id = target_transaction.user_id
    and status = 'aprovado'
  for update;
  if target_listing.id is null then
    raise exception 'O anúncio aprovado associado ao destaque não foi encontrado.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if nullif(target_metadata ->> 'provider_preference_id', '') is not null then
    raise exception 'Esta cobrança já possui um checkout anterior do Mercado Pago. Conclua esse pagamento para evitar uma cobrança duplicada.'
      using errcode = '23514';
  end if;
  if (target_transaction.payment_method = 'pix'
      or target_metadata ? 'pix_payment_id'
      or target_metadata ->> 'requested_payment_method' = 'pix')
    and coalesce(target_metadata ->> 'pix_status', '') not in ('cancelled', 'canceled', 'rejected') then
    raise exception 'Já existe um Pix pendente para esta cobrança. Conclua ou encerre esse Pix antes de escolher o cartão.'
      using errcode = '23514';
  end if;

  previous_attempt_key := nullif(target_metadata ->> 'card_payment_attempt_key', '')::uuid;
  previous_payment_status := target_metadata ->> 'card_payment_status';
  if previous_attempt_key is not null
    and previous_attempt_key <> requested_attempt_key
    and coalesce(previous_payment_status, '') not in ('rejected', 'cancelled', 'canceled') then
    raise exception 'Já existe uma tentativa de cartão em processamento para este destaque.'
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

revoke all on function public.prepare_featured_listing_card_attempt(uuid, bigint, uuid)
  from public, anon, authenticated;
grant execute on function public.prepare_featured_listing_card_attempt(uuid, bigint, uuid)
  to service_role;

create or replace function public.record_featured_listing_card_attempt(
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
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'O resultado do cartão só pode ser registrado pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(external_payment_id), '') is null
    or external_payment_status not in ('pending', 'in_process', 'approved', 'rejected', 'cancelled') then
    raise exception 'O resultado da tentativa de cartão é inválido.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and listing_id = target_listing_id
    and transaction_type = 'featured_listing'
  for update;
  if target_transaction.status = 'pago'
    and target_transaction.provider_payment_id = external_payment_id then
    return;
  end if;
  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if target_transaction.id is null
    or target_transaction.amount_cents <> 1990
    or target_transaction.currency <> 'BRL'
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or (target_transaction.metadata ->> 'source') is distinct from 'purchase'
    or target_metadata ->> 'card_payment_attempt_key' is distinct from target_attempt_key::text then
    raise exception 'A tentativa de cartão não corresponde à cobrança pendente.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      payment_method = 'credit_card',
      provider = 'mercado_pago',
      metadata = target_metadata || jsonb_build_object(
        'card_payment_id', external_payment_id,
        'card_payment_status', external_payment_status
      ),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.record_featured_listing_card_attempt(uuid, bigint, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.record_featured_listing_card_attempt(uuid, bigint, uuid, text, text)
  to service_role;

create or replace function public.release_featured_listing_card_attempt(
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
  target_metadata jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A liberação do cartão só pode ser solicitada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and listing_id = target_listing_id
    and transaction_type = 'featured_listing'
  for update;
  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if target_transaction.id is null
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or target_metadata ->> 'card_payment_attempt_key' is distinct from target_attempt_key::text
    or nullif(target_metadata ->> 'card_payment_id', '') is not null then
    raise exception 'A tentativa de cartão não pode ser liberada.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set metadata = target_metadata || jsonb_build_object('card_payment_status', 'rejected'),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.release_featured_listing_card_attempt(uuid, bigint, uuid)
  from public, anon, authenticated;
grant execute on function public.release_featured_listing_card_attempt(uuid, bigint, uuid)
  to service_role;

create or replace function public.release_featured_listing_pix_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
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
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A liberação do Pix só pode ser solicitada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(external_payment_id), '') is null
    or external_payment_status not in ('cancelled', 'canceled', 'rejected') then
    raise exception 'O Pix só pode ser liberado após cancelamento ou recusa confirmados.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and listing_id = target_listing_id
    and transaction_type = 'featured_listing'
  for update;
  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if target_transaction.id is null
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or target_transaction.amount_cents <> 1990
    or target_metadata ->> 'pix_payment_id' is distinct from external_payment_id then
    raise exception 'O Pix informado não corresponde à cobrança pendente.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set metadata = target_metadata || jsonb_build_object('pix_status', external_payment_status),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.release_featured_listing_pix_attempt(uuid, bigint, text, text)
  from public, anon, authenticated;
grant execute on function public.release_featured_listing_pix_attempt(uuid, bigint, text, text)
  to service_role;

create or replace function public.prepare_featured_listing_pix_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
  requested_attempt_key uuid,
  replaced_payment_id text default null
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
  selected_attempt_key uuid;
  current_pix_status text;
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
    and listing_id = target_listing_id
    and transaction_type = 'featured_listing'
  for update;

  if target_transaction.id is null
    or target_transaction.amount_cents <> 1990
    or target_transaction.currency <> 'BRL'
    or (target_transaction.metadata ->> 'source') is distinct from 'purchase' then
    raise exception 'A transação não corresponde a um destaque avulso válido.'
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
    and status = 'aprovado'
  for update;
  if target_listing.id is null then
    raise exception 'O anúncio aprovado associado ao destaque não foi encontrado.'
      using errcode = '23514';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if nullif(target_metadata ->> 'provider_preference_id', '') is not null then
    raise exception 'Esta cobrança já possui um checkout anterior do Mercado Pago.'
      using errcode = '23514';
  end if;
  if target_transaction.payment_method = 'credit_card'
    and coalesce(target_metadata ->> 'card_payment_status', '') not in ('rejected', 'cancelled', 'canceled') then
    raise exception 'Já existe um cartão em processamento para esta cobrança.'
      using errcode = '23514';
  end if;

  current_payment_id := nullif(target_metadata ->> 'pix_payment_id', '');
  current_qr_code := nullif(target_metadata ->> 'pix_qr_code', '');
  current_qr_code_base64 := nullif(target_metadata ->> 'pix_qr_code_base64', '');
  current_expires_at := nullif(target_metadata ->> 'pix_expires_at', '')::timestamptz;
  current_attempt_key := nullif(target_metadata ->> 'pix_attempt_key', '')::uuid;
  current_pix_status := target_metadata ->> 'pix_status';

  if current_payment_id is not null
    and current_qr_code is not null
    and current_qr_code_base64 is not null
    and current_expires_at > now() then
    return query select target_transaction.id, current_attempt_key, current_payment_id,
      current_qr_code, current_qr_code_base64, current_expires_at, false;
    return;
  end if;

  if current_payment_id is not null
    and (replaced_payment_id is distinct from current_payment_id
      or coalesce(current_pix_status, '') not in ('cancelled', 'canceled', 'rejected')) then
    raise exception 'O Pix anterior precisa ser cancelado pelo Mercado Pago antes de gerar outro.'
      using errcode = '23514';
  end if;

  selected_attempt_key := case
    when current_payment_id is null and current_attempt_key is not null then current_attempt_key
    else requested_attempt_key
  end;
  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      payment_method = 'pix',
      provider = 'mercado_pago',
      metadata = (target_metadata
        - 'card_payment_attempt_key' - 'card_payment_attempt_started_at'
        - 'pix_payment_id' - 'pix_qr_code' - 'pix_qr_code_base64'
        - 'pix_expires_at' - 'pix_provider_expires_at' - 'pix_status')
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

revoke all on function public.prepare_featured_listing_pix_attempt(uuid, bigint, uuid, text)
  from public, anon, authenticated;
grant execute on function public.prepare_featured_listing_pix_attempt(uuid, bigint, uuid, text)
  to service_role;

create or replace function public.record_featured_listing_pix_attempt(
  target_transaction_id uuid,
  target_listing_id bigint,
  target_attempt_key uuid,
  external_payment_id text,
  external_payment_status text,
  qr_code text,
  qr_code_base64 text,
  expires_at timestamptz,
  provider_expires_at timestamptz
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
    raise exception 'O Pix só pode ser registrado pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(external_payment_id), '') is null
    or external_payment_status not in ('pending', 'in_process', 'approved')
    or nullif(btrim(qr_code), '') is null
    or nullif(btrim(qr_code_base64), '') is null
    or expires_at is null
    or provider_expires_at is null
    or expires_at >= provider_expires_at then
    raise exception 'Os dados do Pix retornados pelo Mercado Pago são inválidos.'
      using errcode = '23514';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and listing_id = target_listing_id
    and transaction_type = 'featured_listing'
  for update;
  if target_transaction.status = 'pago'
    and target_transaction.provider_payment_id = external_payment_id then
    return;
  end if;
  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if target_transaction.id is null
    or target_transaction.amount_cents <> 1990
    or target_transaction.currency <> 'BRL'
    or target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or (target_transaction.metadata ->> 'source') is distinct from 'purchase'
    or target_metadata ->> 'pix_attempt_key' is distinct from target_attempt_key::text then
    raise exception 'A tentativa Pix não corresponde à cobrança pendente.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'aguardando_confirmacao',
      payment_method = 'pix',
      provider = 'mercado_pago',
      metadata = target_metadata || jsonb_build_object(
        'requested_payment_method', 'pix',
        'pix_payment_id', external_payment_id,
        'pix_qr_code', qr_code,
        'pix_qr_code_base64', qr_code_base64,
        'pix_expires_at', expires_at,
        'pix_provider_expires_at', provider_expires_at,
        'pix_status', external_payment_status
      ),
      updated_at = now()
  where id = target_transaction.id;
end;
$$;

revoke all on function public.record_featured_listing_pix_attempt(uuid, bigint, uuid, text, text, text, text, timestamptz, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_featured_listing_pix_attempt(uuid, bigint, uuid, text, text, text, text, timestamptz, timestamptz)
  to service_role;

comment on function public.prepare_featured_listing_card_attempt(uuid, bigint, uuid) is
  'Reserves an idempotent Mercado Pago card attempt for a R$ 19.90 featured listing purchase.';
comment on function public.prepare_featured_listing_pix_attempt(uuid, bigint, uuid, text) is
  'Reserves or reuses the Pix attempt for a R$ 19.90 featured listing purchase.';
comment on function public.record_featured_listing_card_attempt(uuid, bigint, uuid, text, text) is
  'Records a validated Mercado Pago card response for a featured listing transaction.';
comment on function public.record_featured_listing_pix_attempt(uuid, bigint, uuid, text, text, text, text, timestamptz, timestamptz) is
  'Stores a validated Mercado Pago Pix payment, QR code, and separate display/provider expiration times.';

commit;
