begin;

create or replace function public.clear_expired_legacy_paid_checkout_preference(
  target_transaction_id uuid,
  target_preference_id text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A preferência antiga só pode ser atualizada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;
  if nullif(btrim(target_preference_id), '') is null then
    raise exception 'A preferência antiga exige um identificador válido.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set metadata = (coalesce(metadata, '{}'::jsonb)
      - 'provider_preference_id'
      - 'checkout_url'
      - 'checkout_configuration_version')
      || jsonb_build_object(
        'expired_legacy_preference_id', target_preference_id,
        'expired_legacy_preference_at', now()
      ),
      updated_at = now()
  where id = target_transaction_id
    and transaction_type in ('subscription', 'individual_listing', 'individual_reactivation')
    and status = 'pago'
    and provider_payment_id is not null
    and metadata ->> 'provider_preference_id' = target_preference_id;

  return found;
end;
$$;

revoke all on function public.clear_expired_legacy_paid_checkout_preference(uuid, text)
  from public, anon, authenticated;
grant execute on function public.clear_expired_legacy_paid_checkout_preference(uuid, text)
  to service_role;

commit;
