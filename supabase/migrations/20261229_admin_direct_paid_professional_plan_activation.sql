begin;

create or replace function public.assign_professional_plan(
  target_user_id uuid,
  target_plan_id text,
  activate_without_charge boolean default true
)
returns public.user_subscriptions
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  owner_type text;
  selected_plan public.billing_plans;
  existing_subscription public.user_subscriptions;
  result public.user_subscriptions;
begin
  if not public.is_admin() then
    raise exception 'Somente administradores podem atribuir planos.'
      using errcode = '42501';
  end if;

  select tipo_usuario into owner_type
  from public.user_profiles
  where user_id = target_user_id;

  select * into selected_plan
  from public.billing_plans
  where id = target_plan_id and active;

  if selected_plan.id is null or selected_plan.account_type is distinct from owner_type then
    raise exception 'O plano selecionado não corresponde ao tipo de conta profissional.'
      using errcode = '23514';
  end if;

  if exists (
    select 1
    from public.billing_transactions
    where user_id = target_user_id
      and transaction_type = 'subscription'
      and status in ('pendente_pagamento', 'aguardando_confirmacao')
  ) then
    raise exception 'Resolva o pagamento pendente antes de alterar ou liberar outro plano.'
      using errcode = '23514';
  end if;

  select * into existing_subscription
  from public.user_subscriptions
  where user_id = target_user_id
  for update;

  if activate_without_charge then
    insert into public.user_subscriptions (
      user_id, plan_id, pending_plan_id, status, payment_status,
      assigned_by, assigned_at, current_period_starts_at, current_period_ends_at,
      billing_period, pending_billing_period
    )
    values (
      target_user_id, target_plan_id, null, 'active', 'cortesia_admin',
      auth.uid(), now(), now(), now() + make_interval(days => selected_plan.validity_days),
      'monthly', null
    )
    on conflict (user_id) do update
    set plan_id = excluded.plan_id,
        pending_plan_id = null,
        status = 'active',
        payment_status = 'cortesia_admin',
        assigned_by = auth.uid(),
        assigned_at = now(),
        current_period_starts_at = now(),
        current_period_ends_at = excluded.current_period_ends_at,
        billing_period = 'monthly',
        pending_billing_period = null,
        updated_at = now()
    returning * into result;
  else
    insert into public.user_subscriptions (
      user_id, plan_id, pending_plan_id, status, payment_status, assigned_by, assigned_at
    )
    values (
      target_user_id,
      case when existing_subscription.status = 'active'
        and existing_subscription.current_period_ends_at > now()
        then existing_subscription.plan_id else null end,
      target_plan_id,
      case when existing_subscription.status = 'active'
        and existing_subscription.current_period_ends_at > now()
        then 'active' else 'pending_payment' end,
      'pendente_pagamento',
      auth.uid(),
      now()
    )
    on conflict (user_id) do update
    set plan_id = case when public.is_professional_subscription_active(target_user_id)
          then public.user_subscriptions.plan_id else null end,
        pending_plan_id = target_plan_id,
        status = case when public.is_professional_subscription_active(target_user_id)
          then 'active' else 'pending_payment' end,
        payment_status = 'pendente_pagamento',
        assigned_by = auth.uid(),
        assigned_at = now(),
        current_period_starts_at = case when public.is_professional_subscription_active(target_user_id)
          then public.user_subscriptions.current_period_starts_at else null end,
        current_period_ends_at = case when public.is_professional_subscription_active(target_user_id)
          then public.user_subscriptions.current_period_ends_at else null end,
        updated_at = now()
    returning * into result;
  end if;

  perform public.enforce_professional_subscription_limits();
  return result;
end;
$$;

revoke all on function public.assign_professional_plan(uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.assign_professional_plan(uuid, text, boolean) to authenticated;

commit;
