begin;

select pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
select set_config('app.featured_action', 'worker', true);

with ranked as (
  select id, row_number() over (order by ordem_destaque nulls last, id)::integer as position
  from public.listings
  where destaque_home and status = 'aprovado'
)
update public.listings as listing
set ordem_destaque = ranked.position
from ranked
where listing.id = ranked.id;

create or replace function public.admin_manage_featured_listing(
  p_admin_user_id uuid,
  p_listing_id bigint,
  p_action text,
  p_other_listing_id bigint default null,
  p_duration_days integer default 7,
  p_activated_at timestamptz default null,
  p_expires_at timestamptz default null,
  p_reconciled_transaction_ids uuid[] default '{}'::uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  actor_id uuid := p_admin_user_id;
  listing_row public.listings;
  other_listing public.listings;
  current_campaign public.featured_listing_campaigns;
  pending_transaction public.billing_transactions;
  open_campaign_id uuid;
  active_count integer;
  listing_position integer;
  other_listing_position integer;
  resolved_start timestamptz;
  resolved_expiry timestamptz;
  resolved_duration integer;
  cancelled_transaction_ids uuid[] := '{}'::uuid[];
  pending_transaction_ids uuid[] := '{}'::uuid[];
  reconciled_transaction_ids uuid[] := '{}'::uuid[];
  before_state jsonb;
  after_state jsonb;
begin
  if actor_id is null or not exists (
    select 1 from public.admin_users where user_id = actor_id
  ) then
    raise exception 'Somente administradores podem gerenciar os destaques.'
      using errcode = '42501';
  end if;
  if p_action is null or p_action not in ('activate', 'queue', 'remove', 'schedule', 'reorder', 'reset_payment') then
    raise exception 'Ação administrativa de destaque inválida.'
      using errcode = '22023';
  end if;
  if p_duration_days is null or p_duration_days not between 1 and 3650 then
    raise exception 'A duração do destaque deve estar entre 1 e 3650 dias.'
      using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('featured-listings-global', 0));
  select * into listing_row
  from public.listings
  where id = p_listing_id
  for update;
  if not found then
    raise exception 'O anúncio não foi encontrado.' using errcode = 'P0002';
  end if;
  if p_action in ('activate', 'queue', 'schedule') and listing_row.status <> 'aprovado' then
    raise exception 'Somente anúncios aprovados podem receber destaque.' using errcode = '23514';
  end if;

  before_state := to_jsonb(listing_row);
  select id into open_campaign_id
  from public.featured_listing_campaigns
  where listing_id = p_listing_id and status in ('queued', 'active')
  limit 1
  for update;

  for pending_transaction in
    select * from public.billing_transactions
    where listing_id = p_listing_id
      and transaction_type = 'featured_listing'
      and status in ('pendente_pagamento', 'aguardando_confirmacao')
    order by id
    for update
  loop
    cancelled_transaction_ids := array_append(cancelled_transaction_ids, pending_transaction.id);
    pending_transaction_ids := array_append(pending_transaction_ids, pending_transaction.id);
    update public.billing_transactions
    set status = 'cancelado',
        metadata = (coalesce(pending_transaction.metadata, '{}'::jsonb) - 'pix_qr_code' - 'pix_qr_code_base64')
          || jsonb_build_object(
            'admin_cancelled_at', now(),
            'admin_cancelled_by', actor_id,
            'admin_cancel_reason', 'featured_listing_modified',
            'admin_previous_status', pending_transaction.status,
            'admin_previous_payment_method', pending_transaction.payment_method
          ),
        updated_at = now()
    where id = pending_transaction.id;
  end loop;

  select coalesce(array_agg(reconciled.id order by reconciled.id), '{}'::uuid[])
  into reconciled_transaction_ids
  from unnest(coalesce(p_reconciled_transaction_ids, '{}'::uuid[])) as reconciled(id);
  if pending_transaction_ids is distinct from reconciled_transaction_ids then
    raise exception 'As cobranças mudaram durante a operação. Atualize e tente novamente.'
      using errcode = '40001';
  end if;

  if p_action = 'reset_payment' then
    null;
  elsif p_action = 'remove' then
    update public.featured_listing_campaigns
    set status = 'cancelled', ended_at = now(), updated_at = now()
    where listing_id = p_listing_id and status in ('queued', 'active');
    perform set_config('app.featured_action', 'worker', true);
    update public.listings
    set destaque_home = false,
        ordem_destaque = null,
        destaque_ativado_em = null,
        destaque_expira_em = null,
        destaque_fila_em = null,
        destaque_origem = null
    where id = p_listing_id;
  elsif p_action = 'reorder' then
    if p_other_listing_id is null or p_other_listing_id = p_listing_id then
      raise exception 'Selecione outro destaque para trocar a posição.' using errcode = '22023';
    end if;
    select * into other_listing
    from public.listings
    where id = p_other_listing_id and destaque_home and status = 'aprovado'
    for update;
    if listing_row.destaque_home is distinct from true
      or listing_row.status <> 'aprovado' or other_listing.id is null then
      raise exception 'Os dois anúncios precisam estar ativos na vitrine.' using errcode = '23514';
    end if;

    with ranked as (
      select id, row_number() over (order by ordem_destaque nulls last, id)::integer as position
      from public.listings
      where destaque_home and status = 'aprovado'
    )
    select
      max(position) filter (where id = p_listing_id),
      max(position) filter (where id = p_other_listing_id)
    into listing_position, other_listing_position
    from ranked;
    if listing_position is null or other_listing_position is null then
      raise exception 'Não foi possível localizar as posições dos destaques. Atualize a lista e tente novamente.'
        using errcode = '23514';
    end if;
    if abs(listing_position - other_listing_position) <> 1 then
      raise exception 'Os destaques selecionados não são vizinhos. Atualize a lista e tente novamente.'
        using errcode = '23514';
    end if;

    perform set_config('app.featured_action', 'worker', true);
    with ranked as (
      select id, row_number() over (order by ordem_destaque nulls last, id)::integer as position
      from public.listings
      where destaque_home and status = 'aprovado'
    ), reordered as (
      select id,
        case
          when id = p_listing_id then other_listing_position
          when id = p_other_listing_id then listing_position
          else position
        end as new_position
      from ranked
    )
    update public.listings as target
    set ordem_destaque = reordered.new_position
    from reordered
    where target.id = reordered.id;
  elsif p_action = 'schedule' then
    if listing_row.destaque_home is distinct from true or open_campaign_id is null then
      raise exception 'Somente um destaque ativo pode ter as datas alteradas.' using errcode = '23514';
    end if;
    resolved_start := coalesce(p_activated_at, listing_row.destaque_ativado_em, now());
    resolved_expiry := coalesce(p_expires_at, listing_row.destaque_expira_em);
    if resolved_start > now() or resolved_expiry is null or resolved_expiry <= now()
      or resolved_expiry <= resolved_start then
      raise exception 'Informe início passado ou atual e uma expiração futura posterior ao início.'
        using errcode = '22023';
    end if;
    resolved_duration := greatest(1, least(3650, ceil(extract(epoch from (resolved_expiry - resolved_start)) / 86400)::integer));
    update public.featured_listing_campaigns
    set source = 'admin', activated_at = resolved_start, expires_at = resolved_expiry,
        duration_days = resolved_duration, updated_at = now()
    where id = open_campaign_id;
    perform set_config('app.featured_action', 'worker', true);
    update public.listings
    set destaque_origem = 'admin', destaque_ativado_em = resolved_start,
        destaque_expira_em = resolved_expiry
    where id = p_listing_id;
  else
    if open_campaign_id is not null then
      update public.featured_listing_campaigns
      set status = 'cancelled', ended_at = now(), updated_at = now()
      where id = open_campaign_id;
    end if;
    perform set_config('app.featured_action', 'worker', true);
    update public.listings
    set destaque_home = false,
        ordem_destaque = null,
        destaque_ativado_em = null,
        destaque_expira_em = null,
        destaque_fila_em = null,
        destaque_origem = null
    where id = p_listing_id;

    if p_action = 'queue' then
      insert into public.featured_listing_campaigns (
        listing_id, user_id, source, status, queued_at, duration_days
      ) values (p_listing_id, listing_row.user_id, 'admin', 'queued', now(), p_duration_days);
      update public.listings
      set destaque_fila_em = now(), destaque_origem = 'admin'
      where id = p_listing_id;
    else
      resolved_start := coalesce(p_activated_at, now());
      if resolved_start > now() then
        raise exception 'O início do destaque não pode estar no futuro.' using errcode = '22023';
      end if;
      resolved_expiry := coalesce(p_expires_at, resolved_start + make_interval(days => p_duration_days));
      if resolved_expiry <= now() or resolved_expiry <= resolved_start then
        raise exception 'A expiração deve ser futura e posterior ao início.' using errcode = '22023';
      end if;
      resolved_duration := greatest(1, least(3650, ceil(extract(epoch from (resolved_expiry - resolved_start)) / 86400)::integer));
      select count(*)::integer into active_count
      from public.featured_listing_campaigns
      where status = 'active' and listing_id <> p_listing_id and expires_at > now();
      if p_action = 'activate' and active_count < 20 then
        insert into public.featured_listing_campaigns (
          listing_id, user_id, source, status, queued_at, activated_at, expires_at, duration_days
        ) values (p_listing_id, listing_row.user_id, 'admin', 'active', now(), resolved_start, resolved_expiry, resolved_duration);
        update public.listings
        set destaque_home = true,
            ordem_destaque = active_count + 1,
            destaque_ativado_em = resolved_start,
            destaque_expira_em = resolved_expiry,
            destaque_fila_em = null,
            destaque_origem = 'admin'
        where id = p_listing_id;
      else
        insert into public.featured_listing_campaigns (
          listing_id, user_id, source, status, queued_at, duration_days
        ) values (p_listing_id, listing_row.user_id, 'admin', 'queued', now(), resolved_duration);
        update public.listings
        set destaque_fila_em = now(), destaque_origem = 'admin'
        where id = p_listing_id;
      end if;
      perform public.process_featured_listing_queue();
    end if;
  end if;

  select * into listing_row from public.listings where id = p_listing_id;
  after_state := to_jsonb(listing_row);
  insert into public.featured_listing_admin_events (
    listing_id, admin_user_id, action, campaign_id, transaction_ids, before_state, after_state
  ) values (
    p_listing_id, actor_id, p_action, open_campaign_id, cancelled_transaction_ids, before_state, after_state
  );

  if p_action = 'remove' then
    perform public.process_featured_listing_queue();
    select * into listing_row from public.listings where id = p_listing_id;
  end if;
  return to_jsonb(listing_row);
end;
$$;

revoke all on function public.admin_manage_featured_listing(uuid, bigint, text, bigint, integer, timestamptz, timestamptz, uuid[])
  from public, anon, authenticated;
grant execute on function public.admin_manage_featured_listing(uuid, bigint, text, bigint, integer, timestamptz, timestamptz, uuid[])
  to service_role;

commit;