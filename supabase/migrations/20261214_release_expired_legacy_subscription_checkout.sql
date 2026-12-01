begin;

create or replace function public.release_expired_legacy_professional_subscription_checkout(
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
    and transaction_type = 'subscription'
  for update;

  if target_transaction.id is null
    or target_transaction.status = 'pago'
    or target_transaction.status = 'cancelado' then
    return false;
  end if;
  if target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method is not null
    or target_transaction.metadata ->> 'provider_preference_id' is distinct from target_preference_id
    or target_transaction.created_at > now() - interval '5 minutes'
    or not exists (
      select 1
      from public.user_subscriptions
      where user_id = target_transaction.user_id
        and pending_plan_id = target_transaction.plan_id
    ) then
    raise exception 'A transação não corresponde a um checkout profissional antigo sem pagamento.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'pendente_pagamento',
      provider = null,
      metadata = (coalesce(metadata, '{}'::jsonb)
        - 'provider_preference_id'
        - 'checkout_url'
        - 'checkout_configuration_version')
        || jsonb_build_object(
          'expired_legacy_preference_id', target_preference_id,
          'expired_legacy_preference_at', now()
        ),
      updated_at = now()
  where id = target_transaction.id;

  return true;
end;
$$;

revoke all on function public.release_expired_legacy_professional_subscription_checkout(uuid, text)
  from public, anon, authenticated;
grant execute on function public.release_expired_legacy_professional_subscription_checkout(uuid, text)
  to service_role;

commit;
