begin;

create or replace function public.release_featured_listing_legacy_checkout(
  target_transaction_id uuid,
  target_listing_id bigint,
  target_preference_id text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_listing public.listings;
  target_metadata jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'O checkout antigo só pode ser liberado pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(target_preference_id), '') is null then
    raise exception 'O checkout antigo exige um identificador de preferência válido.'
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
    or target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method is not null
    or target_transaction.provider_payment_id is not null
    or target_transaction.amount_cents <> 1990
    or target_transaction.currency <> 'BRL'
    or target_metadata ->> 'source' is distinct from 'purchase'
    or target_metadata ->> 'provider_preference_id' is distinct from target_preference_id
    or target_metadata ? 'pix_payment_id'
    or target_metadata ? 'card_payment_id' then
    raise exception 'A cobrança não corresponde a um checkout antigo de destaque ainda não pago.'
      using errcode = '23514';
  end if;

  select * into target_listing
  from public.listings
  where id = target_listing_id
    and user_id = target_transaction.user_id
    and status = 'aprovado'
  for update;
  if target_listing.id is null then
    raise exception 'O anúncio aprovado associado ao checkout antigo não foi encontrado.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'pendente_pagamento',
      payment_method = null,
      provider = null,
      metadata = (target_metadata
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

  return true;
end;
$$;

revoke all on function public.release_featured_listing_legacy_checkout(uuid, bigint, text)
  from public, anon, authenticated;
grant execute on function public.release_featured_listing_legacy_checkout(uuid, bigint, text)
  to service_role;

comment on function public.release_featured_listing_legacy_checkout(uuid, bigint, text) is
  'Releases an unpaid legacy Mercado Pago preference after the preference is expired and its payments are confirmed inactive, allowing a safe featured-listing Pix attempt.';

commit;
