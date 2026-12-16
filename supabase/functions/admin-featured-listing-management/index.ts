import { createClient } from 'npm:@supabase/supabase-js@2'

const PRICE_CENTS = 1990
const activePaymentStatuses = new Set(['pending', 'in_process', 'authorized', 'in_mediation'])
const terminalPaymentStatuses = new Set(['cancelled', 'canceled', 'rejected', 'refunded', 'charged_back'])

const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
}

const respond = (body: Record<string, unknown>, status = 200, headers: HeadersInit = {}) => new Response(
  JSON.stringify(body),
  { status, headers: { ...headers, 'Content-Type': 'application/json' } },
)

const isValidListingId = (value: unknown): value is number => (
  Number.isSafeInteger(value) && Number(value) > 0
)

const isAllowedMode = (mode: string | undefined, accessToken: string | undefined) => (
  (mode === 'test' && accessToken?.startsWith('TEST-'))
  || (mode === 'production' && accessToken?.startsWith('APP_USR-'))
)

const getMetadata = (value: unknown) => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
)

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin')
  const siteUrl = Deno.env.get('MERCADO_PAGO_SITE_URL')
  let siteOrigin = ''
  try {
    const site = new URL(siteUrl || '')
    if (site.protocol === 'https:') siteOrigin = site.origin
  } catch {
    // The endpoint can still serve same-origin requests when no site URL is configured.
  }

  const responseHeaders: Record<string, string> = { ...corsHeaders }
  if (origin && siteOrigin && origin === siteOrigin) responseHeaders['Access-Control-Allow-Origin'] = origin
  const send = (body: Record<string, unknown>, status = 200) => respond(body, status, responseHeaders)
  if (request.method === 'OPTIONS') return new Response('ok', { headers: responseHeaders })
  if (request.method !== 'POST') return send({ error: 'Método não permitido.' }, 405)
  if (origin && origin !== siteOrigin) return send({ error: 'Origem não autorizada.' }, 403)

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const authorization = request.headers.get('Authorization')
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !authorization) {
    return send({ error: 'A gestão administrativa de destaques não está configurada.' }, 503)
  }

  let body: {
    listingId?: unknown
    action?: unknown
    managementAction?: unknown
    otherListingId?: unknown
    durationDays?: unknown
    activatedAt?: unknown
    expiresAt?: unknown
  }
  try {
    body = await request.json()
  } catch {
    return send({ error: 'Corpo da solicitação inválido.' }, 400)
  }

  const listingId = Number(body.listingId)
  const managementAction = typeof body.managementAction === 'string' ? body.managementAction : ''
  const allowedActions = ['activate', 'queue', 'remove', 'schedule', 'reorder', 'reset_payment']
  const otherListingId = body.otherListingId == null ? null : Number(body.otherListingId)
  const durationDays = body.durationDays == null ? 7 : Number(body.durationDays)
  const activatedAt = body.activatedAt == null ? null : String(body.activatedAt)
  const expiresAt = body.expiresAt == null ? null : String(body.expiresAt)
  if (body.action !== 'admin_manage'
    || !isValidListingId(listingId)
    || !allowedActions.includes(managementAction)
    || (otherListingId !== null && !isValidListingId(otherListingId))
    || !Number.isInteger(durationDays)
    || durationDays < 1
    || durationDays > 3650
    || (activatedAt !== null && !Number.isFinite(Date.parse(activatedAt)))
    || (expiresAt !== null && !Number.isFinite(Date.parse(expiresAt)))) {
    return send({ error: 'Ação ou dados do destaque inválidos.' }, 400)
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: userData, error: authError } = await callerClient.auth.getUser()
  if (authError || !userData.user) return send({ error: 'Sessão inválida. Entre novamente.' }, 401)
  const { data: isAdmin, error: adminError } = await callerClient.rpc('is_admin')
  if (adminError || isAdmin !== true) return send({ error: 'Ação disponível somente para administradores.' }, 403)

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const [{ data: listing, error: listingError }, { data: transactions, error: transactionsError }] = await Promise.all([
    serviceClient.from('listings').select('id, user_id, title, status').eq('id', listingId).maybeSingle(),
    serviceClient.from('billing_transactions')
      .select('id, listing_id, user_id, transaction_type, amount_cents, currency, status, payment_method, provider, provider_payment_id, created_at, metadata')
      .eq('listing_id', listingId)
      .eq('transaction_type', 'featured_listing')
      .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
      .order('created_at', { ascending: false }),
  ])
  if (listingError || transactionsError) {
    console.error('Falha ao carregar destaque ou cobranças pendentes:', listingError || transactionsError)
    return send({ error: 'Não foi possível carregar o destaque e suas cobranças.' }, 500)
  }
  if (!listing) return send({ error: 'O anúncio não foi encontrado.' }, 404)

  const accessToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN')
  const mode = Deno.env.get('MERCADO_PAGO_MODE')
  const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim() || ''
  const providerConfigured = Boolean(accessToken && isAllowedMode(mode, accessToken))

  const matchesLegacyPreference = (
    preference: Record<string, unknown>,
    preferenceId: string,
    transactionId: string,
  ) => {
    const metadata = getMetadata(preference.metadata)
    const items = Array.isArray(preference.items) ? preference.items : []
    return String(preference.id) === preferenceId
      && preference.external_reference === transactionId
      && (metadata.billing_transaction_id == null || metadata.billing_transaction_id === transactionId)
      && (!expectedCollectorId || String(preference.collector_id) === expectedCollectorId)
      && items.some((item: Record<string, unknown>) => (
        item.id === transactionId
        && item.currency_id === 'BRL'
        && item.quantity === 1
        && Math.round(Number(item.unit_price) * 100) === PRICE_CENTS
      ))
  }

  const validatePayment = (payment: Record<string, unknown>, transaction: Record<string, unknown>, preferenceId = '') => {
    if (!/^\d+$/.test(String(payment.id))
      || payment.external_reference !== transaction.id
      || payment.currency_id !== 'BRL'
      || Math.round(Number(payment.transaction_amount) * 100) !== transaction.amount_cents
      || payment.live_mode !== (mode === 'production')
      || (expectedCollectorId && String(payment.collector_id) !== expectedCollectorId)
      || (preferenceId && String(payment.preference_id) !== preferenceId)
      || !['pix', 'credit_card'].includes(String(payment.payment_method_id) === 'pix'
        ? 'pix'
        : String(payment.payment_type_id) === 'credit_card' ? 'credit_card' : '')) {
      return false
    }
    return true
  }

  const confirmProviderPayment = async (transaction: Record<string, unknown>, payment: Record<string, unknown>) => {
    const selectedMethod = payment.payment_method_id === 'pix' ? 'pix' : 'credit_card'
    const { error } = await serviceClient.rpc('confirm_listing_billing_transaction', {
      target_transaction_id: transaction.id,
      external_payment_id: String(payment.id),
      selected_payment_method: selectedMethod,
    })
    if (error) throw new Error('O pagamento foi aprovado, mas não foi possível confirmar a cobrança: ' + error.message)
  }

  const closeLegacyPreference = async (transaction: Record<string, unknown>, preferenceId: string) => {
    const preferenceUrl = `https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(preferenceId)}`
    let response = await fetch(preferenceUrl, { headers: { Authorization: `Bearer ${accessToken}` } })
    if (!response.ok) throw new Error('Não foi possível consultar o checkout anterior do Mercado Pago.')
    let preference = await response.json() as Record<string, unknown>
    if (!matchesLegacyPreference(preference, preferenceId, String(transaction.id))) {
      throw new Error('O checkout anterior não corresponde à cobrança deste anúncio.')
    }
    const expiresAt = Date.parse(String(preference.expiration_date_to || ''))
    if (preference.expires !== true || !Number.isFinite(expiresAt) || expiresAt > Date.now()) {
      const now = Date.now()
      response = await fetch(preferenceUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          expires: true,
          expiration_date_from: new Date(now - 60_000).toISOString(),
          expiration_date_to: new Date(now - 1_000).toISOString(),
        }),
      })
      if (!response.ok) throw new Error('O Mercado Pago não aceitou o encerramento do checkout anterior.')
      response = await fetch(preferenceUrl, { headers: { Authorization: `Bearer ${accessToken}` } })
      if (!response.ok) throw new Error('Não foi possível confirmar o encerramento do checkout anterior.')
      preference = await response.json() as Record<string, unknown>
    }
    const finalExpiry = Date.parse(String(preference.expiration_date_to || ''))
    if (!matchesLegacyPreference(preference, preferenceId, String(transaction.id))
      || preference.expires !== true
      || !Number.isFinite(finalExpiry)
      || finalExpiry > Date.now()) {
      throw new Error('O checkout anterior ainda está ativo no Mercado Pago.')
    }
  }

  const reconcilePendingTransaction = async (transaction: Record<string, unknown>) => {
    const metadata = getMetadata(transaction.metadata)
    const preferenceId = typeof metadata.provider_preference_id === 'string'
      ? metadata.provider_preference_id
      : ''
    const hasExternalAttempt = Boolean(
      preferenceId
      || transaction.provider_payment_id
      || metadata.pix_payment_id
      || metadata.card_payment_id
      || metadata.pix_attempt_key
      || metadata.card_payment_attempt_key,
    )
    if (!hasExternalAttempt) return
    if (!providerConfigured) {
      throw new Error('Configure as credenciais do Mercado Pago para encerrar esta tentativa com segurança.')
    }
    if (preferenceId) await closeLegacyPreference(transaction, preferenceId)

    const searchUrl = new URL('https://api.mercadopago.com/v1/payments/search')
    searchUrl.searchParams.set('external_reference', String(transaction.id))
    searchUrl.searchParams.set('limit', '100')
    searchUrl.searchParams.set('sort', 'date_created')
    searchUrl.searchParams.set('criteria', 'desc')
    const searchResponse = await fetch(searchUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
    if (!searchResponse.ok) throw new Error('Não foi possível conferir os pagamentos desta tentativa no Mercado Pago.')
    const payload = await searchResponse.json()
    const payments = Array.isArray(payload?.results) ? payload.results as Record<string, unknown>[] : null
    const total = Number(payload?.paging?.total)
    if (!payments || !Number.isSafeInteger(total) || total !== payments.length) {
      throw new Error('A consulta dos pagamentos está incompleta; nenhuma cobrança foi alterada.')
    }

    let approvedPayment: Record<string, unknown> | null = null
    for (const payment of payments) {
      if (!validatePayment(payment, transaction, preferenceId)) {
        throw new Error('Foi encontrada uma cobrança incompatível com este anúncio; a tentativa foi mantida para análise.')
      }
      if (payment.status === 'approved') {
        if (approvedPayment && String(approvedPayment.id) !== String(payment.id)) {
          throw new Error('Há mais de um pagamento aprovado nesta cobrança; é necessária conferência manual.')
        }
        approvedPayment = payment
        continue
      }
      if (terminalPaymentStatuses.has(String(payment.status))) continue
      if (!activePaymentStatuses.has(String(payment.status))) {
        throw new Error('O Mercado Pago retornou um estado de pagamento desconhecido; nenhuma alteração foi feita.')
      }

      const paymentId = String(payment.id)
      const cancellationResponse = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': `admin-featured-cancel:${transaction.id}:${paymentId}`,
          },
          body: JSON.stringify({ status: 'cancelled' }),
        },
      )
      if (!cancellationResponse.ok) {
        throw new Error('O Mercado Pago não encerrou o pagamento pendente. Tente novamente.')
      }
      const cancelledPayment = await cancellationResponse.json() as Record<string, unknown>
      if (cancelledPayment.status === 'approved') {
        if (approvedPayment && String(approvedPayment.id) !== String(cancelledPayment.id)) {
          throw new Error('Há mais de um pagamento aprovado nesta cobrança; é necessária conferência manual.')
        }
        approvedPayment = cancelledPayment
        continue
      }
      if (!terminalPaymentStatuses.has(String(cancelledPayment.status))) {
        throw new Error('O pagamento continua ativo no Mercado Pago; a alteração do destaque foi interrompida.')
      }

      const verifyResponse = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      )
      if (!verifyResponse.ok) throw new Error('Não foi possível confirmar o cancelamento no Mercado Pago.')
      const verifiedPayment = await verifyResponse.json() as Record<string, unknown>
      if (!validatePayment(verifiedPayment, transaction, preferenceId)) {
        throw new Error('A confirmação do cancelamento retornou dados incompatíveis.')
      }
      if (verifiedPayment.status === 'approved') approvedPayment = verifiedPayment
      else if (!terminalPaymentStatuses.has(String(verifiedPayment.status))) {
        throw new Error('O pagamento continua ativo no Mercado Pago; a alteração do destaque foi interrompida.')
      }
    }

    if (approvedPayment) await confirmProviderPayment(transaction, approvedPayment)
  }

  try {
    for (const transaction of transactions || []) await reconcilePendingTransaction(transaction)

    const reconciledTransactionIds = new Set((transactions || []).map((transaction) => transaction.id))
    const { data: stillPendingTransactions, error: pendingTransactionsError } = await serviceClient
      .from('billing_transactions')
      .select('id')
      .eq('listing_id', listingId)
      .eq('transaction_type', 'featured_listing')
      .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
    if (pendingTransactionsError) throw pendingTransactionsError
    if ((stillPendingTransactions || []).some((transaction) => !reconciledTransactionIds.has(transaction.id))) {
      throw new Error('Uma nova cobrança foi iniciada durante a alteração. Atualize e tente novamente.')
    }

    const { data: listingData, error: mutationError } = await serviceClient.rpc('admin_manage_featured_listing', {
      p_admin_user_id: userData.user.id,
      p_listing_id: listingId,
      p_action: managementAction,
      p_other_listing_id: otherListingId,
      p_duration_days: durationDays,
      p_activated_at: activatedAt,
      p_expires_at: expiresAt,
      p_reconciled_transaction_ids: (stillPendingTransactions || []).map((transaction) => transaction.id),
    })
    if (mutationError) {
      console.error('Falha ao aplicar operação administrativa de destaque:', mutationError.message)
      const errorMessage = mutationError.message?.includes('listings_featured_order_check')
        ? 'Não foi possível trocar a posição do destaque. Atualize a lista e tente novamente.'
        : mutationError.message || 'Não foi possível atualizar o destaque.'
      return send({ error: errorMessage }, 409)
    }
    return send({ status: 'updated', listing: listingData })
  } catch (error) {
    console.error('Falha ao reconciliar cobranças para gestão do destaque:', {
      listingId,
      error: error instanceof Error ? error.message : 'erro desconhecido',
    })
    return send({ error: error instanceof Error ? error.message : 'Não foi possível encerrar as cobranças pendentes.' }, 409)
  }
})