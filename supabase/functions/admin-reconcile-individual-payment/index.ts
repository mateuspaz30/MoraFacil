import { createClient } from 'npm:@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
}

const jsonResponse = (body: Record<string, unknown>, status = 200, origin = '') => {
  const headers: Record<string, string> = { ...corsHeaders, 'Content-Type': 'application/json' }
  if (origin) headers['Access-Control-Allow-Origin'] = origin
  return new Response(JSON.stringify(body), { status, headers })
}

Deno.serve(async (request) => {
  const siteUrl = Deno.env.get('MERCADO_PAGO_SITE_URL')
  let allowedOrigin = ''
  try {
    const site = new URL(siteUrl || '')
    if (site.protocol === 'https:') allowedOrigin = site.origin
  } catch {
    // Missing or invalid site configuration is reported by the request validation below.
  }

  const origin = request.headers.get('Origin') || ''
  const responseOrigin = origin && origin === allowedOrigin ? origin : ''
  if (request.method === 'OPTIONS') return new Response('ok', { headers: { ...corsHeaders, ...(responseOrigin ? { 'Access-Control-Allow-Origin': responseOrigin } : {}) } })
  if (request.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405, responseOrigin)
  if (!allowedOrigin || (origin && origin !== allowedOrigin)) {
    return jsonResponse({ error: 'Origem não autorizada ou configuração do site inválida.' }, origin ? 403 : 503)
  }

  const authorization = request.headers.get('Authorization')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const accessToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN')
  const mode = Deno.env.get('MERCADO_PAGO_MODE')
  if (!authorization || !supabaseUrl || !anonKey || !serviceRoleKey || !accessToken
    || !['test', 'production'].includes(mode || '')) {
    console.error('Configuração da reconciliação de pagamento incompleta.')
    return jsonResponse({ error: 'A reconciliação de pagamento não está configurada.' }, 503, responseOrigin)
  }
  if ((mode === 'test' && !accessToken.startsWith('TEST-'))
    || (mode === 'production' && !accessToken.startsWith('APP_USR-'))) {
    console.error('O Access Token não corresponde ao modo Mercado Pago configurado.')
    return jsonResponse({ error: 'A configuração do ambiente Mercado Pago é inválida.' }, 503, responseOrigin)
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const [{ data: userData, error: authError }, { data: isAdmin, error: adminError }] = await Promise.all([
    callerClient.auth.getUser(),
    callerClient.rpc('is_admin'),
  ])
  if (authError || !userData.user) return jsonResponse({ error: 'Sessão inválida. Entre novamente.' }, 401, responseOrigin)
  if (adminError || isAdmin !== true) return jsonResponse({ error: 'Somente administradores podem reconciliar pagamentos.' }, 403, responseOrigin)

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: 'Corpo da solicitação inválido.' }, 400, responseOrigin)
  }

  if (!body || typeof body !== 'object') return jsonResponse({ error: 'Corpo da solicitação inválido.' }, 400, responseOrigin)
  const requestBody = body as Record<string, unknown>
  const paymentId = typeof requestBody.paymentId === 'string' ? requestBody.paymentId.trim() : ''
  const listingId = typeof requestBody.listingId === 'string' ? requestBody.listingId.trim() : ''
  if (!/^\d+$/.test(paymentId)) return jsonResponse({ error: 'Informe um ID de pagamento válido.' }, 400, responseOrigin)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(listingId)) {
    return jsonResponse({ error: 'Anúncio inválido para reconciliação.' }, 400, responseOrigin)
  }

  let paymentResponse: Response
  try {
    paymentResponse = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
  } catch (error) {
    console.error('Falha ao consultar o pagamento para reconciliação:', error)
    return jsonResponse({ error: 'Não foi possível consultar o pagamento no Mercado Pago.' }, 502, responseOrigin)
  }
  if (!paymentResponse.ok) {
    console.error('Mercado Pago recusou a consulta para reconciliação:', paymentResponse.status)
    return jsonResponse({ error: 'O Mercado Pago não retornou o pagamento solicitado.' }, 502, responseOrigin)
  }

  const payment = await paymentResponse.json()
  if (String(payment.id) !== paymentId || payment.status !== 'approved') {
    return jsonResponse({ error: 'O pagamento ainda não está aprovado no Mercado Pago.' }, 409, responseOrigin)
  }

  const expectedLiveMode = mode === 'production'
  if (typeof payment.live_mode !== 'boolean'
    || payment.live_mode !== expectedLiveMode
    || payment.currency_id !== 'BRL'
    || Math.round(Number(payment.transaction_amount) * 100) !== 490
    || typeof payment.external_reference !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(payment.external_reference)) {
    return jsonResponse({ error: 'Os dados do pagamento não correspondem a uma cobrança individual de R$ 4,90 neste ambiente.' }, 409, responseOrigin)
  }

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: transaction, error: transactionError } = await serviceClient
    .from('billing_transactions')
    .select('id, user_id, listing_id, transaction_type, amount_cents, currency, status, payment_method, provider_payment_id, metadata')
    .eq('id', payment.external_reference)
    .maybeSingle()
  if (transactionError) {
    console.error('Falha ao localizar transação para reconciliação:', transactionError)
    return jsonResponse({ error: 'Não foi possível validar a transação local.' }, 500, responseOrigin)
  }
  if (!transaction
    || !transaction.listing_id
    || transaction.listing_id !== listingId
    || !['individual_listing', 'individual_reactivation'].includes(transaction.transaction_type)
    || transaction.amount_cents !== 490
    || transaction.currency !== 'BRL') {
    return jsonResponse({ error: 'O pagamento não está vinculado a uma cobrança individual válida.' }, 409, responseOrigin)
  }
  const [{ data: profile, error: profileError }, { data: listing, error: listingError }] = await Promise.all([
    serviceClient.from('user_profiles').select('tipo_usuario').eq('user_id', transaction.user_id).maybeSingle(),
    serviceClient.from('listings').select('id, user_id').eq('id', transaction.listing_id).maybeSingle(),
  ])
  if (profileError || listingError) {
    console.error('Falha ao validar titularidade da cobrança:', profileError || listingError)
    return jsonResponse({ error: 'Não foi possível validar o anúncio da cobrança.' }, 500, responseOrigin)
  }
  if (profile?.tipo_usuario !== 'pessoa_fisica' || listing?.user_id !== transaction.user_id) {
    return jsonResponse({ error: 'A transação não pertence a um anúncio válido de pessoa física.' }, 409, responseOrigin)
  }

  const metadata = transaction.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata as Record<string, unknown>
    : {}
  const paymentPreferenceId = payment.preference_id == null ? '' : String(payment.preference_id).trim()
  if (paymentPreferenceId && paymentPreferenceId !== metadata.provider_preference_id) {
    return jsonResponse({ error: 'A preferência do pagamento não corresponde à transação local.' }, 409, responseOrigin)
  }

  const actualPaymentMethod = payment.payment_method_id === 'pix'
    ? 'pix'
    : payment.payment_type_id === 'credit_card'
      ? 'credit_card'
      : null
  const expectedPaymentMethod = transaction.payment_method || metadata.requested_payment_method
  if (!actualPaymentMethod || expectedPaymentMethod !== actualPaymentMethod) {
    return jsonResponse({ error: 'O meio de pagamento não corresponde à cobrança local.' }, 409, responseOrigin)
  }

  const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
  if (expectedCollectorId && String(payment.collector_id) !== expectedCollectorId) {
    return jsonResponse({ error: 'O pagamento foi recebido por outra conta Mercado Pago.' }, 409, responseOrigin)
  }

  if (transaction.status === 'pago' && transaction.provider_payment_id === paymentId) {
    return jsonResponse({ status: 'already_confirmed', listingId: transaction.listing_id }, 200, responseOrigin)
  }
  if (!['pendente_pagamento', 'aguardando_confirmacao'].includes(transaction.status)) {
    return jsonResponse({ error: 'A transação não está aguardando confirmação.' }, 409, responseOrigin)
  }

  const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
    target_transaction_id: transaction.id,
    external_payment_id: paymentId,
    selected_payment_method: actualPaymentMethod,
  })
  if (confirmationError) {
    console.error('Falha ao confirmar a cobrança reconciliada:', confirmationError)
    return jsonResponse({ error: 'Não foi possível registrar a confirmação do pagamento.' }, 500, responseOrigin)
  }

  return jsonResponse({ status: 'confirmed', listingId: transaction.listing_id }, 200, responseOrigin)
})
