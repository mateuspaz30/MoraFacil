import { Check, Clock3, CreditCard, Star } from 'lucide-react'

const formatDate = (value) => value && !Number.isNaN(new Date(value).getTime())
  ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' }).format(new Date(value))
  : 'Ainda não definido'

const formatPrice = (priceCents) => priceCents == null
  ? 'Valor a definir'
  : new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(priceCents / 100)

const subscriptionStatus = (subscription) => {
  if (!subscription) return 'Sem assinatura ativa'
  if (subscription.status === 'suspended') return 'Suspensa'
  if (subscription.status === 'past_due'
    || (subscription.current_period_ends_at && new Date(subscription.current_period_ends_at) <= new Date())) return 'Vencida'
  return ({
    inactive: 'Inativa',
    pending_payment: 'Aguardando pagamento',
    awaiting_confirmation: 'Aguardando confirmação',
    active: 'Ativa',
    cancelled: 'Cancelada',
  })[subscription.status] || 'Sem assinatura ativa'
}

const isActiveListing = (listing) => String(listing.status || '').trim().toLocaleLowerCase('pt-BR') === 'aprovado'

export default function ProfessionalSubscriptionPanel({
  subscription,
  plans,
  listings,
  loading,
  error,
  message,
  savingPlanId,
  now,
  onStartCheckout,
}) {
  const activePlan = plans.find((plan) => plan.id === subscription?.plan_id)
  const pendingPlan = plans.find((plan) => plan.id === subscription?.pending_plan_id)
  const displayPlan = activePlan || pendingPlan
  const activeListingCount = listings.filter(isActiveListing).length
  const featuredCount = listings.filter((listing) => isActiveListing(listing) && listing.destaque_home).length
  const endDate = subscription?.current_period_ends_at
  const daysRemaining = endDate
    ? Math.max(0, Math.ceil((new Date(endDate).getTime() - now) / 86400000))
    : null
  const paidPlans = plans.filter((plan) => plan.active && plan.plan_kind === 'paid')

  return (
    <section className="my-area-panel professional-subscription-panel" aria-labelledby="professional-subscription-title">
      <div className="my-area-panel-heading">
        <div>
          <h2 id="professional-subscription-title">Assinatura e Planos</h2>
          <p>Consulte seu plano, validade e uso dos limites da conta profissional.</p>
        </div>
      </div>

      {error && <p className="my-area-feedback error" role="alert">{error}</p>}
      {message && <p className="my-area-feedback" role="status">{message}</p>}
      {loading ? <p className="account-empty" role="status">Carregando assinatura e planos…</p> : (
        <>
          <div className="professional-subscription-overview">
            <div><small>Plano atual</small><strong>{displayPlan?.name || 'Nenhum plano'}</strong></div>
            <div><small>Status</small><strong>{subscriptionStatus(subscription)}</strong></div>
            <div><small>Mensalidade atual</small><strong>{displayPlan ? formatPrice(displayPlan.monthly_price_cents) : '—'}</strong></div>
            <div><small>Selo verificado</small><strong>{displayPlan?.verified_badge ? 'Incluído' : 'Não incluído'}</strong></div>
            <div><small>Início do período</small><strong>{formatDate(subscription?.current_period_starts_at)}</strong></div>
            <div><small>Vencimento</small><strong>{formatDate(endDate)}</strong></div>
            <div><small>Dias restantes</small><strong>{daysRemaining == null ? '—' : daysRemaining}</strong></div>
          </div>

          <div className="professional-subscription-usage" aria-label="Uso dos limites do plano">
            <div>
              <span><CreditCard size={17} aria-hidden="true" />Anúncios ativos</span>
              <strong>{activeListingCount} / {displayPlan?.active_listing_limit ?? '—'}</strong>
            </div>
            <div>
              <span><Star size={17} aria-hidden="true" />Destaques ativos</span>
              <strong>{featuredCount} / {displayPlan?.featured_listing_limit ?? '—'}</strong>
            </div>
          </div>

          {pendingPlan && subscription?.pending_plan_id && (
            <p className="professional-subscription-pending">
              <Clock3 size={17} aria-hidden="true" />
              {pendingPlan.name} está aguardando confirmação de pagamento.
            </p>
          )}

          <div className="professional-subscription-plan-list">
            <h3>Planos disponíveis</h3>
            {paidPlans.length ? paidPlans.map((plan) => {
              const isPending = subscription?.pending_plan_id === plan.id
              const isCurrent = subscription?.plan_id === plan.id
              const canCheckout = Number.isSafeInteger(plan.monthly_price_cents) && plan.monthly_price_cents > 0
              const actionLabel = isPending
                ? 'Retomar pagamento'
                : !subscription || ['inactive', 'cancelled', 'past_due', 'suspended'].includes(subscription.status)
                  ? 'Assinar plano'
                  : isCurrent
                    ? 'Renovar plano'
                    : 'Alterar plano'
              return (
                <article className="professional-subscription-plan" key={plan.id}>
                  <div>
                    <small className="professional-subscription-plan-code">{plan.plan_code || plan.id}</small>
                    <h4>{plan.name}</h4>
                    <strong>{formatPrice(plan.monthly_price_cents)}<small> / mês · lançamento/fundador</small></strong>
                    {plan.suggested_monthly_price_cents > plan.monthly_price_cents && (
                      <p className="professional-subscription-suggested-price">
                        Mensalidade sugerida: {formatPrice(plan.suggested_monthly_price_cents)}
                      </p>
                    )}
                    <ul>
                      <li><Check size={15} aria-hidden="true" />Até {plan.active_listing_limit} anúncios ativos</li>
                      <li><Check size={15} aria-hidden="true" />Até {plan.featured_listing_limit} destaques</li>
                      <li><Check size={15} aria-hidden="true" />Validade de {plan.validity_days} dias</li>
                      <li><Check size={15} aria-hidden="true" />{plan.verified_badge ? 'Selo verificado incluído' : 'Sem selo verificado'}</li>
                    </ul>
                  </div>
                  <button
                    type="button"
                    disabled={!canCheckout || savingPlanId === plan.id}
                    onClick={() => onStartCheckout(plan)}
                  >
                    {savingPlanId === plan.id ? 'Preparando pagamento…' : canCheckout ? actionLabel : 'Preço a definir'}
                  </button>
                </article>
              )
            }) : <p className="account-empty">Os planos pagos serão disponibilizados após a configuração dos valores.</p>}
          </div>
          <p className="professional-subscription-note">
            Pagamentos são processados pelo Mercado Pago. O plano e os anúncios só são atualizados após a confirmação segura do pagamento.
          </p>
        </>
      )}
    </section>
  )
}
