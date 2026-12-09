import {
  ArrowRight,
  Building2,
  Check,
  Clock3,
  Crown,
  Gem,
  Headset,
  ShieldCheck,
  Star,
  UserRound,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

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
    pending_payment: 'Pendente de pagamento',
    awaiting_confirmation: 'Aguardando confirmação',
    active: 'Ativa',
    cancelled: 'Cancelada',
  })[subscription.status] || 'Sem assinatura ativa'
}

const isActiveListing = (listing) => String(listing.status || '').trim().toLocaleLowerCase('pt-BR') === 'aprovado'

const getUsagePercent = (count, limit) => {
  if (limit == null || !Number.isFinite(Number(limit))) return null
  if (Number(limit) <= 0) return 0
  return Math.min(100, Math.round((count / Number(limit)) * 100))
}

const getPlanDescription = (index) => [
  'Ideal para quem está começando.',
  'Para quem quer mais visibilidade.',
  'Para grandes oportunidades.',
][Math.min(index, 2)]

const billingPeriods = [
  { id: 'monthly', label: 'Mensal', days: 30, months: 1, discount: 0 },
  { id: 'quarterly', label: 'Trimestral', days: 90, months: 3, discount: 10 },
  { id: 'annual', label: 'Anual', days: 365, months: 12, discount: 20 },
]

const getPeriodPrice = (plan, period) => ({
  monthly: plan.monthly_price_cents,
  quarterly: plan.quarterly_price_cents,
  annual: plan.annual_price_cents,
})[period]

const getPlanBenefits = (plan) => [
  `Até ${plan.active_listing_limit} anúncios ativos`,
  `Até ${plan.featured_listing_limit} ${plan.featured_listing_limit === 1 ? 'destaque' : 'destaques'}`,
  plan.verified_badge ? 'Selo verificado incluído' : 'Selo verificado não incluído',
  'Suporte prioritário',
  plan.featured_listing_limit > 0 ? 'Maior visibilidade nos resultados' : 'Perfil profissional',
]

const statusTone = (subscription) => {
  if (subscription?.status === 'active' && (!subscription.current_period_ends_at || new Date(subscription.current_period_ends_at) > new Date())) return 'active'
  if (['pending_payment', 'awaiting_confirmation'].includes(subscription?.status)) return 'pending'
  return 'inactive'
}

export default function ProfessionalSubscriptionPanel({
  subscription,
  pendingCheckout,
  plans,
  listings,
  loading,
  error,
  message,
  savingPlanId,
  now,
  onStartCheckout,
  onReplacePendingPix,
}) {
  const [selectedBillingPeriod, setSelectedBillingPeriod] = useState(null)
  const [pendingActionError, setPendingActionError] = useState('')
  const [replacingPendingPix, setReplacingPendingPix] = useState(false)
  const [pendingReplacementTarget, setPendingReplacementTarget] = useState(null)
  const [pendingPixNow, setPendingPixNow] = useState(Date.now)
  const closePendingDialogRef = useRef(null)
  const billingPeriod = selectedBillingPeriod || subscription?.pending_billing_period || subscription?.billing_period || 'monthly'
  const pendingPixExpiresAt = Date.parse(pendingCheckout?.expiresAt || '')
  const hasPendingPix = pendingCheckout?.paymentMethod === 'pix'
  const pendingPixIsOpen = hasPendingPix
    && (!Number.isFinite(pendingPixExpiresAt) || pendingPixExpiresAt > pendingPixNow)
  const pendingPixSecondsRemaining = Number.isFinite(pendingPixExpiresAt)
    ? Math.max(0, Math.ceil((pendingPixExpiresAt - pendingPixNow) / 1000))
    : null
  const pendingPixProgress = pendingPixSecondsRemaining == null
    ? 0
    : Math.min(100, Math.round(((300 - pendingPixSecondsRemaining) / 300) * 100))

  useEffect(() => {
    if (!hasPendingPix || !Number.isFinite(pendingPixExpiresAt)) return undefined
    const intervalId = window.setInterval(() => setPendingPixNow(Date.now()), 1000)
    return () => window.clearInterval(intervalId)
  }, [hasPendingPix, pendingPixExpiresAt])

  useEffect(() => {
    if (!pendingReplacementTarget) return undefined
    closePendingDialogRef.current?.focus()
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !replacingPendingPix) setPendingReplacementTarget(null)
      if (event.key !== 'Tab') return
      const dialog = closePendingDialogRef.current?.closest('[role="dialog"]')
      const focusableElements = dialog?.querySelectorAll('button:not(:disabled)')
      if (!focusableElements?.length) return
      const firstElement = focusableElements[0]
      const lastElement = focusableElements[focusableElements.length - 1]
      if (event.shiftKey && document.activeElement === firstElement) {
        event.preventDefault()
        lastElement.focus()
      } else if (!event.shiftKey && document.activeElement === lastElement) {
        event.preventDefault()
        firstElement.focus()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [pendingReplacementTarget, replacingPendingPix])

  const activePlan = plans.find((plan) => plan.id === subscription?.plan_id)
  const pendingPlan = plans.find((plan) => plan.id === subscription?.pending_plan_id)
  const displayPlan = activePlan || pendingPlan
  const activeListingCount = listings.filter(isActiveListing).length
  const featuredCount = listings.filter((listing) => (
    isActiveListing(listing)
    && listing.destaque_origem === 'plano'
    && (listing.destaque_home || listing.destaque_fila_em)
  )).length
  const endDate = subscription?.current_period_ends_at
  const daysRemaining = endDate
    ? Math.max(0, Math.ceil((new Date(endDate).getTime() - now) / 86400000))
    : null
  const paidPlans = plans.filter((plan) => plan.active && plan.plan_kind === 'paid')
  const listingPercent = getUsagePercent(activeListingCount, displayPlan?.active_listing_limit)
  const featuredPercent = getUsagePercent(featuredCount, displayPlan?.featured_listing_limit)
  const statusLabel = subscriptionStatus(subscription)
  const statusClass = statusTone(subscription)
  const selectedPeriod = billingPeriods.find((period) => period.id === billingPeriod) || billingPeriods[0]
  const formatMonthlyEquivalent = (totalCents, months) => formatPrice(Math.round(totalCents / months))
  const pendingPlanName = plans.find((plan) => plan.id === pendingCheckout?.planId)?.name
  const pendingPeriodLabel = billingPeriods.find((period) => period.id === pendingCheckout?.billingPeriod)?.label || 'Mensal'

  const selectBillingPeriod = (period) => {
    setPendingActionError('')
    setSelectedBillingPeriod(period.id)
  }

  const startPlanCheckout = (plan, period, isPendingExact) => {
    setPendingActionError('')
    if (pendingPixIsOpen && !isPendingExact) {
      setPendingReplacementTarget({ plan, period })
      return
    }
    onStartCheckout(plan, period.id)
  }

  const resumePendingPix = () => {
    const plan = plans.find((item) => item.id === pendingCheckout?.planId)
    const period = billingPeriods.find((item) => item.id === pendingCheckout?.billingPeriod)
    if (!plan || !period) {
      setPendingActionError('Não foi possível localizar o plano e o ciclo do Pix pendente.')
      setPendingReplacementTarget(null)
      return
    }
    setPendingReplacementTarget(null)
    onStartCheckout(plan, period.id)
  }

  const confirmPendingPixReplacement = async () => {
    if (!pendingReplacementTarget || replacingPendingPix) return
    setReplacingPendingPix(true)
    setPendingActionError('')
    try {
      const result = await onReplacePendingPix(pendingCheckout)
      if (result?.status === 'paid') {
        setPendingReplacementTarget(null)
        setPendingActionError('O Pix pendente já foi pago. A assinatura foi atualizada; nenhum novo checkout foi iniciado.')
        return
      }
      if (!['replaced', 'expired'].includes(result?.status)) {
        throw new Error('O Pix anterior não foi cancelado. O novo checkout não foi iniciado.')
      }
      const { plan, period } = pendingReplacementTarget
      setPendingReplacementTarget(null)
      onStartCheckout(plan, period.id)
    } catch (error) {
      setPendingActionError(error.message)
    } finally {
      setReplacingPendingPix(false)
    }
  }

  const renderUsage = (label, count, limit, percent, Icon) => (
    <div className="professional-subscription-usage-item">
      <div className="professional-subscription-usage-heading">
        <span>{label}</span>
        <strong>{count} de {limit ?? '—'}</strong>
      </div>
      <div className="professional-subscription-progress-row">
        <div
          className="professional-subscription-progress"
          role="progressbar"
          aria-label={label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent ?? 0}
        >
          <span style={{ width: `${percent ?? 0}%` }} />
        </div>
        <span className="professional-subscription-progress-value">{percent == null ? '—' : `${percent}%`}</span>
      </div>
      <Icon className="professional-subscription-usage-icon" size={16} aria-hidden="true" />
    </div>
  )

  return (
    <section className="my-area-panel professional-subscription-panel" aria-labelledby="professional-subscription-title">
      {error && <p className="my-area-feedback error" role="alert">{error}</p>}
      {message && <p className="my-area-feedback" role="status">{message}</p>}
      {loading ? <p className="account-empty" role="status">Carregando assinatura e planos…</p> : (
        <div className="professional-subscription-layout">
          <main className="professional-subscription-main">
            <header className="professional-subscription-heading">
              <h2 id="professional-subscription-title">Assinatura e Planos</h2>
              <p>Gerencie sua assinatura, acompanhe seus limites e escolha o plano ideal para o seu momento.</p>
            </header>

            <section className="professional-subscription-current" aria-label="Plano atual e utilização">
              <div className="professional-subscription-current-plan">
                <span className="professional-subscription-current-icon" aria-hidden="true">
                  {displayPlan?.account_type === 'imobiliaria' ? <Building2 size={26} /> : <UserRound size={26} />}
                </span>
                <div>
                  <small>Plano atual</small>
                  <strong>{displayPlan?.name || 'Nenhum plano'}</strong>
                  <p className={statusClass}>{subscription?.status === 'active' && statusClass === 'active'
                    ? 'Seu plano está ativo e funcionando normalmente.'
                    : statusLabel}</p>
                </div>
              </div>
              {renderUsage('Anúncios utilizados', activeListingCount, displayPlan?.active_listing_limit, listingPercent, Building2)}
              {renderUsage('Destaques utilizados', featuredCount, displayPlan?.featured_listing_limit, featuredPercent, Star)}
            </section>

            {pendingActionError && !pendingReplacementTarget && <p className="my-area-feedback error" role="alert">{pendingActionError}</p>}
            {pendingPlan && subscription?.pending_plan_id
              && (pendingCheckout?.paymentMethod !== 'pix' || pendingPixIsOpen) && (
              <p className="professional-subscription-pending">
                <Clock3 size={17} aria-hidden="true" />
                {pendingPlan.name} ({pendingPeriodLabel.toLocaleLowerCase('pt-BR')}) está aguardando confirmação de pagamento.
                {pendingPixIsOpen
                  ? ' Retome este Pix ou escolha outra opção para substituí-lo.'
                  : ' Os recursos do plano serão atualizados após a confirmação do Mercado Pago.'}
              </p>
            )}

            <section className="professional-subscription-benefits-card" aria-labelledby="professional-subscription-benefits-title">
              <div className="professional-subscription-section-heading">
                <Gem size={27} aria-hidden="true" />
                <div>
                  <h3 id="professional-subscription-benefits-title">Benefícios do seu plano</h3>
                  <p>Aproveite todos os recursos incluídos na sua assinatura.</p>
                </div>
              </div>
              <ul className="professional-subscription-benefits">
                {[
                  displayPlan ? `Até ${displayPlan.active_listing_limit} anúncios ativos` : 'Anúncios conforme o limite do plano',
                  displayPlan ? `${displayPlan.featured_listing_limit} ${displayPlan.featured_listing_limit === 1 ? 'destaque disponível' : 'destaques disponíveis'}` : 'Destaques conforme o plano',
                  'Perfil profissional',
                  displayPlan?.verified_badge ? 'Selo verificado' : 'Selo verificado não incluído',
                  'Maior visibilidade nos resultados',
                  'Suporte prioritário',
                  'Ferramentas exclusivas',
                ].map((benefit) => (
                  <li key={benefit}><Check size={18} aria-hidden="true" /><span>{benefit}</span></li>
                ))}
              </ul>
            </section>

            <section className="professional-subscription-plan-section" aria-labelledby="professional-subscription-plans-title">
              <div className="professional-subscription-section-heading plans">
                <div>
                  <h3 id="professional-subscription-plans-title">Planos disponíveis</h3>
                  <p>Escolha o plano ideal para o seu momento. Você pode alterar a qualquer momento.</p>
                </div>
              </div>
              <div className="professional-subscription-period-selector" role="group" aria-label="Periodicidade dos planos">
                {billingPeriods.map((period) => (
                  <button
                    key={period.id}
                    type="button"
                    className={billingPeriod === period.id ? 'active' : ''}
                    aria-pressed={billingPeriod === period.id}
                    disabled={replacingPendingPix}
                    onClick={() => selectBillingPeriod(period)}
                  >
                    <span className="professional-subscription-period-label">{period.label}</span>
                    {period.discount > 0 && (
                      <span className="professional-subscription-period-discount">
                        Economize {period.discount}%
                      </span>
                    )}
                  </button>
                ))}
              </div>
              <div className="professional-subscription-plan-list">
                {paidPlans.length ? paidPlans.map((plan, index) => {
                  const planBillingPeriod = billingPeriod
                  const period = billingPeriods.find((item) => item.id === planBillingPeriod) || selectedPeriod
                  const isPendingExact = subscription?.pending_plan_id === plan.id
                    && (subscription?.pending_billing_period || 'monthly') === period.id
                  const isPendingPixExact = pendingPixIsOpen
                    && pendingCheckout?.planId === plan.id
                    && pendingCheckout?.billingPeriod === period.id
                  const isCurrent = subscription?.plan_id === plan.id
                  const planPriceCents = getPeriodPrice(plan, period.id)
                  const isActiveCurrentPlan = isCurrent && statusClass === 'active' && (subscription?.billing_period || 'monthly') === period.id
                  const canCheckout = Number.isSafeInteger(planPriceCents) && planPriceCents > 0
                  const actionLabel = isPendingExact
                    ? `Retomar pagamento · ${period.label.toLocaleLowerCase('pt-BR')}`
                    : !subscription || ['inactive', 'cancelled', 'past_due', 'suspended'].includes(subscription.status)
                      ? isCurrent ? 'Renovar plano' : 'Assinar plano'
                      : isActiveCurrentPlan
                        ? 'Plano atual'
                        : 'Alterar plano'
                  return (
                    <article
                      className={`professional-subscription-plan${isCurrent ? ' current' : ''}${index === 1 ? ' popular' : ''}`}
                      key={plan.id}
                    >
                      {isCurrent && <span className="professional-subscription-plan-badge current">Seu plano</span>}
                      {!isCurrent && index === 1 && <span className="professional-subscription-plan-badge popular">Mais popular</span>}
                      <div className="professional-subscription-plan-content">
                        <h4>{plan.name}</h4>
                        <p className="professional-subscription-plan-description">{getPlanDescription(index)}</p>
                        <div className="professional-subscription-plan-price-block">
                          <strong className="professional-subscription-plan-price">
                            {formatPrice(planPriceCents)}
                            <small>{period.id === 'monthly' ? ' / mês' : ` / ${period.label.toLocaleLowerCase('pt-BR')}`}</small>
                          </strong>
                          {period.id !== 'monthly' && Number.isSafeInteger(planPriceCents) && (
                            <small className="professional-subscription-period-equivalent">
                              Equivale a {formatMonthlyEquivalent(planPriceCents, period.months)}/mês
                            </small>
                          )}
                          <span className="professional-subscription-validity">Validade de {period.days} dias</span>
                          {isPendingPixExact && pendingPixSecondsRemaining != null && (
                            <div className="professional-subscription-pix-countdown">
                              <div className="professional-subscription-pix-countdown-label">
                                <span>Pix expira em</span>
                                <strong>
                                  {`${String(Math.floor(pendingPixSecondsRemaining / 60)).padStart(2, '0')}:${String(pendingPixSecondsRemaining % 60).padStart(2, '0')}`}
                                </strong>
                              </div>
                              <div
                                className="professional-subscription-pix-countdown-track"
                                role="progressbar"
                                aria-label="Tempo transcorrido do prazo do Pix"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={pendingPixProgress}
                              >
                                <span style={{ width: `${pendingPixProgress}%` }} />
                              </div>
                            </div>
                          )}
                        </div>
                        <ul>
                          {getPlanBenefits(plan).map((benefit) => (
                            <li key={benefit}><Check size={17} aria-hidden="true" />{benefit}</li>
                          ))}
                        </ul>
                      </div>
                      <button
                        type="button"
                        disabled={!canCheckout || (isActiveCurrentPlan && !isPendingExact) || savingPlanId === plan.id || replacingPendingPix}
                        onClick={() => startPlanCheckout(plan, period, isPendingExact)}
                      >
                        {replacingPendingPix ? 'Substituindo Pix pendente…' : savingPlanId === plan.id ? 'Preparando pagamento…' : canCheckout
                          ? isPendingPixExact ? 'Retomar pagamento · Pix' : actionLabel
                          : 'Preço a definir'}
                      </button>
                    </article>
                  )
                }) : <p className="account-empty">Os planos pagos serão disponibilizados após a configuração dos valores.</p>}
              </div>
            </section>
            <p className="professional-subscription-note">
              Pagamentos são processados pelo Mercado Pago. O plano e os anúncios só são atualizados após a confirmação segura do pagamento.
            </p>
          </main>

          <aside className="professional-subscription-sidebar" aria-label="Resumo da assinatura">
            <section className="professional-subscription-sidebar-card">
              <h3><UserRound size={24} aria-hidden="true" />Resumo da conta</h3>
              <dl className="professional-subscription-summary">
                <div><dt>Plano</dt><dd>{displayPlan?.name || 'Nenhum plano'}</dd></div>
                <div><dt>Status</dt><dd className={`professional-subscription-status ${statusClass}`}><span aria-hidden="true" />{statusLabel}</dd></div>
                <div><dt>Valor do ciclo</dt><dd>{displayPlan ? formatPrice(getPeriodPrice(displayPlan, subscription?.billing_period || 'monthly')) : '—'}</dd></div>
                <div><dt>Periodicidade</dt><dd>{billingPeriods.find((period) => period.id === (subscription?.billing_period || 'monthly'))?.label || 'Mensal'}</dd></div>
                <div><dt>Próxima renovação</dt><dd>{endDate ? formatDate(endDate) : '—'}</dd></div>
                <div><dt>Dias restantes</dt><dd>{daysRemaining == null ? '—' : `${daysRemaining} ${daysRemaining === 1 ? 'dia' : 'dias'}`}</dd></div>
              </dl>
            </section>

            <section className="professional-subscription-sidebar-card">
              <h3><Crown size={24} aria-hidden="true" />Dicas para aproveitar seu plano</h3>
              <ul className="professional-subscription-sidebar-benefits">
                {[
                  'A validade do ciclo começa após a confirmação do pagamento pelo Mercado Pago.',
                  'Confira a próxima renovação e planeje a continuidade do seu plano.',
                  'Use fotos nítidas e informações completas para apresentar melhor cada imóvel.',
                  'Responda rapidamente aos interessados para não perder oportunidades.',
                  `Organize seus anúncios e destaques dentro dos limites do plano${displayPlan ? ` (${displayPlan.active_listing_limit} anúncios e ${displayPlan.featured_listing_limit} destaques)` : ''}.`,
                ].map((benefit) => (
                  <li key={benefit}><Check size={18} aria-hidden="true" /><span>{benefit}</span></li>
                ))}
              </ul>
            </section>

            <section className="professional-subscription-support-card">
              <span className="professional-subscription-support-icon" aria-hidden="true"><Headset size={29} /></span>
              <h3>Dúvidas sobre os planos?</h3>
              <p>Nossa equipe está pronta para te ajudar a escolher o melhor plano para o seu negócio.</p>
              <button type="button" disabled title="Canal de suporte ainda não configurado.">
                Falar com o suporte <ArrowRight size={18} aria-hidden="true" />
              </button>
              <small>Canal de suporte ainda não configurado.</small>
            </section>
          </aside>
          {pendingReplacementTarget && (
            <div
              className="professional-subscription-pix-dialog-backdrop"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget && !replacingPendingPix) setPendingReplacementTarget(null)
              }}
            >
              <section
                className="professional-subscription-pix-dialog"
                role="dialog"
                aria-modal="true"
                aria-labelledby="professional-subscription-pix-dialog-title"
                aria-describedby="professional-subscription-pix-dialog-description"
              >
                <header className="professional-subscription-pix-dialog-header">
                  <span className="professional-subscription-pix-dialog-icon" aria-hidden="true">
                    <Clock3 size={25} />
                  </span>
                  <button
                    ref={closePendingDialogRef}
                    type="button"
                    className="professional-subscription-pix-dialog-close"
                    aria-label="Fechar diálogo"
                    disabled={replacingPendingPix}
                    onClick={() => setPendingReplacementTarget(null)}
                  >
                    <X size={20} />
                  </button>
                </header>
                <h3 id="professional-subscription-pix-dialog-title">Você já tem um Pix em andamento</h3>
                <p id="professional-subscription-pix-dialog-description">
                  O pagamento de <strong>{pendingPlanName || 'seu plano atual'} · {pendingPeriodLabel.toLocaleLowerCase('pt-BR')}</strong> ainda está pendente.
                  Você pode retomar esse Pix ou cancelá-lo com segurança para seguir com a nova opção.
                </p>
                <div className="professional-subscription-pix-dialog-summary">
                  <div>
                    <span>Nova opção</span>
                    <strong>{pendingReplacementTarget.plan.name}</strong>
                  </div>
                  <div>
                    <span>Ciclo</span>
                    <strong>{pendingReplacementTarget.period.label}</strong>
                  </div>
                  <div>
                    <span>Valor</span>
                    <strong>{formatPrice(getPeriodPrice(pendingReplacementTarget.plan, pendingReplacementTarget.period.id))}</strong>
                  </div>
                </div>
                <p className="professional-subscription-pix-dialog-note">
                  <ShieldCheck size={17} aria-hidden="true" />
                  Antes de substituir, vamos confirmar o status com o Mercado Pago. Se o Pix já tiver sido pago, a confirmação será mantida e outro checkout não será iniciado.
                </p>
                {pendingActionError && <p className="professional-subscription-pix-dialog-error" role="alert">{pendingActionError}</p>}
                <div className="professional-subscription-pix-dialog-actions">
                  <button
                    type="button"
                    className="professional-subscription-pix-dialog-secondary"
                    disabled={replacingPendingPix}
                    onClick={resumePendingPix}
                  >
                    Retomar Pix atual
                  </button>
                  <button
                    type="button"
                    className="professional-subscription-pix-dialog-primary"
                    disabled={replacingPendingPix}
                    onClick={confirmPendingPixReplacement}
                  >
                    {replacingPendingPix ? 'Verificando Pix…' : 'Substituir e continuar'}
                  </button>
                </div>
              </section>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
