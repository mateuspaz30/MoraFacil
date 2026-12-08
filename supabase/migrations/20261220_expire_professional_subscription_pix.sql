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
  pix_expires_at timestamptz;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A expiração do Pix só pode ser confirmada pelo serviço de cobrança.'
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
  if target_transaction.status = 'cancelado' and target_metadata ? 'pix_expired_at' then
    return 'expired';
  end if;
  if target_transaction.status not in ('pendente_pagamento', 'aguardando_confirmacao')
    or target_transaction.payment_method <> 'pix'
    or nullif(target_metadata ->> 'pix_expires_at', '') is null then
    raise exception 'A cobrança não é um Pix pendente expirável.'
      using errcode = '23514';
  end if;

  pix_expires_at := (target_metadata ->> 'pix_expires_at')::timestamptz;
  if pix_expires_at > now() then
    return 'pending';
  end if;

  target_billing_period := coalesce(target_metadata ->> 'billing_period', 'monthly');
  select * into target_subscription
  from public.user_subscriptions
  where user_id = target_transaction.user_id
  for update;
  if target_subscription.user_id is null
    or target_subscription.pending_plan_id is distinct from target_transaction.plan_id
    or coalesce(target_subscription.pending_billing_period, 'monthly') <> target_billing_period then
    raise exception 'A assinatura não corresponde ao Pix expirado.'
      using errcode = '23514';
  end if;

  update public.billing_transactions
  set status = 'cancelado',
      metadata = (target_metadata - 'pix_qr_code' - 'pix_qr_code_base64')
        || jsonb_build_object('pix_expired_at', now(), 'pix_status', 'expired'),
      updated_at = now()
  where id = target_transaction.id;

  update public.user_subscriptions
  set pending_plan_id = null,
      pending_billing_period = null,
      status = case
        when plan_id is null then 'inactive'
        when current_period_ends_at > now() then 'active'
        else 'past_due'
      end,
      payment_status = case
        when plan_id is null then 'isento'
        else 'pago'
      end,
      updated_at = now()
  where user_id = target_transaction.user_id;

  return 'expired';
end;
$$;

revoke all on function public.expire_professional_subscription_pix(uuid)
  from public, anon, authenticated;
grant execute on function public.expire_professional_subscription_pix(uuid)
  to service_role;

commit;
