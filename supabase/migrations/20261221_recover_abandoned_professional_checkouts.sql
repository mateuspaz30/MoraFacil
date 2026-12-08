begin;

create or replace function public.expire_professional_subscription_pix(target_transaction_id uuid)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  target_transaction public.billing_transactions;
  target_subscription public.user_subscriptions;
  target_metadata jsonb;
  target_billing_period text;
  expiry_reason text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A expiração da cobrança só pode ser confirmada pelo serviço de cobrança.'
      using errcode = '42501';
  end if;

  select * into target_transaction
  from public.billing_transactions
  where id = target_transaction_id
    and transaction_type = 'subscription'
  for update;

  if target_transaction.id is null then
    raise exception 'Cobrança de assinatura não encontrada.'
      using errcode = 'P0002';
  end if;

  target_metadata := coalesce(target_transaction.metadata, '{}'::jsonb);
  if target_transaction.status = 'pago' then
    return 'paid';
  end if;
  if target_transaction.status = 'cancelado'
    and (target_metadata ? 'pix_expired_at' or target_metadata ? 'checkout_expired_at') then
    return 'expired';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao') then
    raise exception 'A cobrança não está pendente.'
      using errcode = '23514';
  end if;

  if target_transaction.payment_method = 'pix'
    and nullif(target_metadata ->> 'pix_expires_at', '') is not null then
    if (target_metadata ->> 'pix_expires_at')::timestamptz > now() then
      return 'pending';
    end if;
    expiry_reason := 'pix';
  elsif target_transaction.payment_method is null
    and target_transaction.provider is null
    and target_transaction.created_at <= now() - interval '5 minutes'
    and not (target_metadata ?| array[
      'provider_preference_id',
      'pix_payment_id',
      'pix_attempt_key',
      'card_payment_id',
      'card_payment_attempt_key'
    ]) then
    expiry_reason := 'abandoned';
  else
    raise exception 'A cobrança não é um Pix expirado nem um checkout abandonado.'
      using errcode = '23514';
  end if;

  target_billing_period := coalesce(target_metadata ->> 'billing_period', 'monthly');
  select * into target_subscription
  from public.user_subscriptions
  where user_id = target_transaction.user_id
  for update;
  if target_subscription.user_id is null
    or target_subscription.pending_plan_id is distinct from target_transaction.plan_id
    or coalesce(target_subscription.pending_billing_period, 'monthly') <> target_billing_period then
    raise exception 'A assinatura não corresponde à cobrança expirada.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'cancelado',
      metadata = case expiry_reason
        when 'pix' then (target_metadata - 'pix_qr_code' - 'pix_qr_code_base64')
          || jsonb_build_object('pix_expired_at', now(), 'pix_status', 'expired')
        else target_metadata
          || jsonb_build_object('checkout_expired_at', now(), 'checkout_status', 'abandoned')
      end,
      updated_at = now()
  where id = target_transaction.id;

  update public.user_subscriptions as target_subscription
  set pending_plan_id = null,
      pending_billing_period = null,
      status = case
        when target_subscription.plan_id is null then 'inactive'
        when target_subscription.current_period_ends_at > now() then 'active'
        else 'past_due'
      end,
      payment_status = case
        when target_subscription.plan_id is null then 'isento'
        when exists (
          select 1
          from public.billing_plans as current_plan
          where current_plan.id = target_subscription.plan_id
            and current_plan.plan_kind <> 'paid'
        ) then 'cortesia_admin'
        else 'pago'
      end,
      updated_at = now()
  where target_subscription.user_id = target_transaction.user_id;

  return 'expired';
end;
$$;

revoke all on function public.expire_professional_subscription_pix(uuid)
  from public, anon, authenticated;
grant execute on function public.expire_professional_subscription_pix(uuid)
  to service_role;

do $$
declare
  stale_transaction record;
begin
  for stale_transaction in
    select billing_tx.id
    from public.billing_transactions as billing_tx
    join public.user_subscriptions as subscription
      on subscription.user_id = billing_tx.user_id
      and subscription.pending_plan_id = billing_tx.plan_id
      and coalesce(subscription.pending_billing_period, 'monthly')
        = coalesce(billing_tx.metadata ->> 'billing_period', 'monthly')
    where billing_tx.transaction_type = 'subscription'
      and billing_tx.status in ('pendente_pagamento', 'aguardando_confirmacao')
      and billing_tx.payment_method is null
      and billing_tx.provider is null
      and billing_tx.created_at <= now() - interval '5 minutes'
      and not (coalesce(billing_tx.metadata, '{}'::jsonb) ?| array[
        'provider_preference_id',
        'pix_payment_id',
        'pix_attempt_key',
        'card_payment_id',
        'card_payment_attempt_key'
      ])
  loop
    perform public.expire_professional_subscription_pix(stale_transaction.id);
  end loop;
end;
$$;

commit;
