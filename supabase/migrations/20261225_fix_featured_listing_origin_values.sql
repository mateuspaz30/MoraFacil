begin;

-- Keep the listing projection aligned with campaign.source values used by the
-- activation, expiration, and cancellation functions.
alter table public.listings
  drop constraint if exists listings_destaque_origem_check;

update public.listings
set destaque_origem = case destaque_origem
  when 'plano' then 'plan'
  when 'compra' then 'purchase'
  else destaque_origem
end
where destaque_origem in ('plano', 'compra');

alter table public.listings
  add constraint listings_destaque_origem_check
  check (destaque_origem is null or destaque_origem in ('plan', 'purchase', 'admin'));

comment on column public.listings.destaque_origem is
  'Current featured campaign source: plan, purchase, or admin.';

commit;
