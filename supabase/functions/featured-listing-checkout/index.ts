import { createClient } from 'npm:@supabase/supabase-js@2'

const PRICE_CENTS = 1990
const CONFIGURATION_VERSION = 'featured-listing-v2'

const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
}

const jsonResponse = (body: Record<string, unknown>, status = 200, headers: HeadersInit = {}) => new Response(
  JSON.stringify(body),
  { status, headers: { ...headers, 'Content-Type': 'application/json' } },
)

const isAllowedCheckoutUrl = (value: string) => {
  try {
    const url = new URL(value)
    return url.protocol === 'https:'
      && (url.hostname === 'mercadopago.com.br'
        || url.hostname.endsWith('.mercadopago.com.br')
        || url.hostname === 'mercadopago.com'
        || url.hostname.endsWith('.mercadopago.com'))
  } catch {
    return false
  }
}

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin')
  const siteUrl = Deno.env.get('MERCADO_PAGO_SITE_URL')
  let siteOrigin = ''
  try {
    const site = new URL(siteUrl || '')
    if (site.protocol === 'https:') siteOrigin = site.origin
  } catch {
    // Report missing or malformed site configuration as a normal checkout response.
  }
  const responseHeaders: Record<string, string> = { ...corsHeaders }
  if (origin && siteOrigin && origin === siteOrigin) responseHeaders['Access-Control-Allow-Origin'] = origin
  const respond = (body: Record<string, unknown>, status = 200) => jsonResponse(body, status, responseHeaders)

  if (request.method === 'OPTIONS') return new Response('ok', { headers: responseHeaders })
  if (request.method !== 'POST') return respond({ error: 'Método não permitido.' }, 405)

  const authorization = request.headers.get('Authorization')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const accessToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN')
  const mode = Deno.env.get('MERCADO_PAGO_MODE')
  if (!authorization || !supabaseUrl || !anonKey || !serviceRoleKey || !accessToken || !siteUrl) {
    return respond({ error: 'O checkout ainda não está configurado no servidor.' }, 503)
  }
  if (!['test', 'production'].includes(mode || '')) {
    return respond({ error: 'Configure MERCADO_PAGO_MODE como test ou production.' }, 503)
  }
  if ((mode === 'test' && !accessToken.startsWith('TEST-'))
    || (mode === 'production' && !accessToken.startsWith('APP_USR-'))) {
    return respond({ error: 'O Access Token não corresponde ao modo do Mercado Pago configurado.' }, 503)
  }
  if (!siteOrigin) return respond({ error: 'MERCADO_PAGO_SITE_URL precisa ser uma URL HTTPS válida.' }, 503)
  if (origin && origin !== siteOrigin) return respond({ error: 'Origem não autorizada.' }, 403)

  let body: { listingId?: unknown }
  try {
    body = await request.json()
  } catch {
    return respond({ error: 'Corpo da solicitação inválido.' }, 400)
  }
  const listingId = Number(body.listingId)
  if (!Number.isSafeInteger(listingId) || listingId <= 0) {
    return respond({ error: 'Identificador de anúncio inválido.' }, 400)
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: userData, error: authError } = await callerClient.auth.getUser()
  if (authError || !userData.user) return respond({ error: 'Sessão inválida. Entre novamente.' }, 401)

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: listing, error: listingError } = await serviceClient.from('listings')
    .select('id, user_id, title, status')
    .eq('id', listingId)
    .eq('user_id', userData.user.id)
    .maybeSingle()
  if (listingError) {
    console.error('Falha ao validar a conta para compra de destaque:', listingError)
    return respond({ error: 'Não foi possível validar o anúncio para o checkout.' }, 500)
  }
  if (!listing || listing.status !== 'aprovado') {
    return respond({ error: 'Somente um anúncio aprovado pertencente à sua conta pode receber destaque.' }, 403)
  }
  const { data: transaction, error: createError } = await serviceClient.rpc(
    'create_featured_listing_checkout',
    { target_listing_id: listingId },
  ).maybeSingle()
  if (createError || !transaction) {
    console.error('Falha ao criar ou reutilizar a cobrança de destaque:', createError)
    return respond({
      error: createError?.message || 'Não foi possível iniciar a cobrança deste anúncio.',
    }, createError?.code === '23514' ? 409 : 500)
  }
  const metadata = transaction.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata as Record<string, unknown>
    : {}
  if (transaction.transaction_type !== 'featured_listing'
    || transaction.listing_id !== listing.id
    || transaction.user_id !== userData.user.id
    || transaction.amount_cents !== PRICE_CENTS
    || transaction.currency !== 'BRL'
    || !['pendente_pagamento', 'aguardando_confirmacao'].includes(transaction.status)
    || metadata.source !== 'purchase') {
    console.error('RPC retornou uma cobrança de destaque incompatível.')
    return respond({ error: 'A cobrança retornada não corresponde ao destaque solicitado.' }, 409)
  }

  const savedCheckoutUrl = typeof metadata.checkout_url === 'string' ? metadata.checkout_url : ''
  if (typeof metadata.provider_preference_id === 'string' && isAllowedCheckoutUrl(savedCheckoutUrl)) {
    return respond({
      status: 'pending',
      checkout_url: savedCheckoutUrl,
      transaction_id: transaction.id,
    })
  }

  const webhookUrl = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`
  const backUrl = new URL(`${new URL(siteUrl).pathname.replace(/\/+$/, '')}/minha-area/meus-imoveis`, siteOrigin)
  backUrl.searchParams.set('destaque', 'retorno')
  backUrl.searchParams.set('transacao', transaction.id)
  let methodsResponse: Response
  try {
    methodsResponse = await fetch('https://api.mercadopago.com/v1/payment_methods', {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
  } catch (error) {
    console.error('Falha ao consultar os meios de pagamento do Mercado Pago:', error)
    return respond({ error: 'Não foi possível consultar os meios de pagamento. Tente novamente.' }, 502)
  }
  if (!methodsResponse.ok) {
    console.error('Mercado Pago recusou a consulta de meios de pagamento:', methodsResponse.status)
    return respond({ error: 'O Mercado Pago não disponibilizou os meios de pagamento para esta conta.' }, 502)
  }
  const methodsPayload = await methodsResponse.json().catch(() => null)
  const paymentMethods = Array.isArray(methodsPayload) ? methodsPayload : []
  if (!paymentMethods.some((method: Record<string, unknown>) => (
    method.id === 'pix' && method.payment_type_id === 'bank_transfer'
  )) || !paymentMethods.some((method: Record<string, unknown>) => method.payment_type_id === 'credit_card')) {
    return respond({ error: 'Pix e cartão de crédito precisam estar habilitados na conta Mercado Pago.' }, 409)
  }
  const excludedPaymentTypeIds = new Set(
    paymentMethods
      .map((method: Record<string, unknown>) => method.payment_type_id)
      .filter((type: unknown): type is string => (
        typeof type === 'string'
        && !['bank_transfer', 'credit_card', 'account_money'].includes(type)
      )),
  )
  excludedPaymentTypeIds.add('account_money')
  const excludedPaymentTypes = [...excludedPaymentTypeIds].map((id) => ({ id }))
  const preferenceBody = {
    items: [{
      id: transaction.id,
      title: `Destaque de anúncio: ${listing.title || `#${listing.id}`}`,
      quantity: 1,
      unit_price: PRICE_CENTS / 100,
      currency_id: 'BRL',
    }],
    payer: mode === 'production' && userData.user.email ? { email: userData.user.email } : undefined,
    external_reference: transaction.id,
    metadata: {
      billing_transaction_id: transaction.id,
      listing_id: listing.id,
      transaction_type: 'featured_listing',
    },
    notification_url: webhookUrl,
    back_urls: {
      success: backUrl.toString(),
      pending: backUrl.toString(),
      failure: backUrl.toString(),
    },
    auto_return: 'approved',
    payment_methods: {
      excluded_payment_types: excludedPaymentTypes,
    },
  }

  let preferenceResponse: Response
  try {
    preferenceResponse = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `${transaction.id}:${CONFIGURATION_VERSION}`,
      },
      body: JSON.stringify(preferenceBody),
    })
  } catch (error) {
    console.error('Falha ao criar preferência de destaque no Mercado Pago:', error)
    return respond({ error: 'Não foi possível iniciar o checkout. Tente novamente.' }, 502)
  }
  const preference = await preferenceResponse.json().catch(() => null)
  if (!preferenceResponse.ok) {
    const preferenceCauses = Array.isArray(preference?.cause)
      ? preference.cause.map((cause: Record<string, unknown>) => ({
        code: cause.code,
        description: cause.description,
      }))
      : []
    console.error(
      'Mercado Pago recusou a preferência de destaque:',
      preferenceResponse.status,
      preference?.message || '',
      preferenceCauses,
    )
    const causeDescription = preferenceCauses
      .map((cause: { description?: unknown }) => typeof cause.description === 'string' ? cause.description : '')
      .filter(Boolean)
      .join(' ')
    const providerMessage = typeof preference?.message === 'string' ? preference.message : ''
    const detail = causeDescription || providerMessage
    return respond({
      error: detail
        ? `O Mercado Pago recusou a criação do checkout: ${detail}`
        : 'O Mercado Pago não conseguiu iniciar o pagamento. Tente novamente.',
    }, 502)
  }

  const checkoutUrl = mode === 'test'
    ? preference?.sandbox_init_point || preference?.init_point
    : preference?.init_point
  const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
  const preferenceItem = Array.isArray(preference?.items) && preference.items.length === 1
    ? preference.items[0]
    : null
  const preferenceAmountCents = preferenceItem
    ? Math.round(Number(preferenceItem.unit_price) * Number(preferenceItem.quantity) * 100)
    : null
  if (typeof preference?.id !== 'string'
    || typeof checkoutUrl !== 'string'
    || !isAllowedCheckoutUrl(checkoutUrl)
    || preference.external_reference !== transaction.id
    || (expectedCollectorId && String(preference.collector_id) !== expectedCollectorId)
    || (typeof preference.live_mode === 'boolean' && preference.live_mode !== (mode === 'production'))
    || !preferenceItem
    || preferenceItem.currency_id !== 'BRL'
    || preferenceAmountCents !== PRICE_CENTS) {
    console.error('Mercado Pago retornou uma preferência de destaque incompatível.', {
      hasId: typeof preference?.id === 'string',
      collectorMatches: !expectedCollectorId || String(preference?.collector_id) === expectedCollectorId,
      amountMatches: preferenceAmountCents === PRICE_CENTS,
      currencyMatches: preferenceItem?.currency_id === 'BRL',
      liveMode: preference?.live_mode,
    })
    return respond({ error: 'O Mercado Pago retornou uma resposta de checkout inválida.' }, 502)
  }

  const { error: recordError } = await serviceClient.rpc('record_featured_listing_checkout', {
    target_transaction_id: transaction.id,
    external_preference_id: preference.id,
    checkout_url: checkoutUrl,
  })
  if (recordError) {
    console.error('Falha ao registrar preferência do destaque:', recordError)
    return respond({ error: 'O checkout foi criado, mas não foi possível registrar a cobrança.' }, 500)
  }

  return respond({
    status: 'pending',
    checkout_url: checkoutUrl,
    transaction_id: transaction.id,
  })
})
