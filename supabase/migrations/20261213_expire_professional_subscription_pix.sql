begin;

create extension if not exists pg_net with schema extensions;

create or replace function public.verify_professional_subscription_pix_expirer_secret(
  target_secret text
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, public, vault
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'A validação do agendador só pode ser feita pelo serviço de cobrança.'
      using errcode = '42501';
  end if;

  return exists (
    select 1
    from vault.decrypted_secrets
    where name = 'professional_subscription_pix_expirer_cron_secret'
      and decrypted_secret = target_secret
  );
end;
$$;

revoke all on function public.verify_professional_subscription_pix_expirer_secret(text)
  from public, anon, authenticated;
grant execute on function public.verify_professional_subscription_pix_expirer_secret(text)
  to service_role;

create or replace function public.mark_professional_subscription_pix_expired(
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
    and transaction_type = 'subscription'
  for update;

  if target_transaction.id is null
    or target_transaction.status = 'pago'
    or target_transaction.status = 'cancelado' then
    return false;
  end if;

  if target_transaction.status <> 'aguardando_confirmacao'
    or target_transaction.payment_method <> 'pix'
    or target_transaction.metadata ->> 'pix_payment_id' is distinct from target_payment_id
    or nullif(target_transaction.metadata ->> 'pix_expires_at', '') is null
    or nullif(target_transaction.metadata ->> 'pix_expires_at', '')::timestamptz > now()
    or not exists (
      select 1
      from public.user_subscriptions
      where user_id = target_transaction.user_id
        and pending_plan_id = target_transaction.plan_id
    ) then
    raise exception 'A transação não corresponde a um Pix de assinatura expirado.'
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
  return true;
end;
$$;

revoke all on function public.mark_professional_subscription_pix_expired(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.mark_professional_subscription_pix_expired(uuid, text, text)
  to service_role;

do $$
begin
  if not exists (
    select 1
    from vault.decrypted_secrets
    where name = 'professional_subscription_pix_expirer_cron_secret'
  ) then
    perform vault.create_secret(
      replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
      'professional_subscription_pix_expirer_cron_secret',
      'Authentication secret for the scheduled professional subscription Pix expiry worker.'
    );
  end if;

  perform cron.unschedule(jobid)
  from cron.job
  where jobname = 'morafacil-expire-professional-subscription-pix';

  perform cron.schedule(
    'morafacil-expire-professional-subscription-pix',
    '* * * * *',
    $job$
      select net.http_post(
        url := 'https://dnoymcdzselkmpdwcepw.supabase.co/functions/v1/expire-professional-subscription-pix',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'x-cron-secret', (
            select decrypted_secret
            from vault.decrypted_secrets
            where name = 'professional_subscription_pix_expirer_cron_secret'
          )
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 120000
      );
    $job$
  );
end;
$$;

commit;
