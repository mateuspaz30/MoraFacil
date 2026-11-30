import { createClient } from 'npm:@supabase/supabase-js@2'

const checkoutConfigurationVersion = 'professional-subscription-v1'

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
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const accessToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN')
  const mode = Deno.env.get('MERCADO_PAGO_MODE')

  let siteOrigin = ''
  try {
    const site = new URL(siteUrl || '')
    if (site.protocol === 'https:') siteOrigin = site.origin
  } catch {
    // Missing or invalid checkout configuration is reported below.
  }

  const responseHeaders: Record<string, string> = { ...corsHeaders }
  if (origin && siteOrigin && origin === siteOrigin) responseHeaders['Access-Control-Allow-Origin'] = origin
  const respond = (body: Record<string, unknown>, status = 200) => jsonResponse(body, status, responseHeaders)

  if (request.method === 'OPTIONS') return new Response('ok', { headers: responseHeaders })
  if (request.method !== 'POST') return respond({ error: 'Método não permitido.' }, 405)
  if (!request.headers.get('Authorization') || !supabaseUrl || !anonKey || !serviceRoleKey || !accessToken || !siteOrigin) {
    return respond({ error: 'O checkout de assinatura ainda não está configurado no servidor.' }, 503)
  }
  if (!['test', 'production'].includes(mode || '')
    || (mode === 'test' && !accessToken.startsWith('TEST-'))
    || (mode === 'production' && !accessToken.startsWith('APP_USR-'))) {
    return respond({ error: 'A configuração do Mercado Pago não corresponde ao modo de pagamento.' }, 503)
  }
  if (origin && origin !== siteOrigin) return respond({ error: 'Origem não autorizada.' }, 403)

  let body: { planId?: unknown }
  try {
    body = await request.json()
  } catch {
    return respond({ error: 'Corpo da solicitação inválido.' }, 400)
  }
  const planId = typeof body.planId === 'string' ? body.planId.trim() : ''
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(planId)) {
    return respond({ error: 'Plano inválido.' }, 400)
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: request.headers.get('Authorization') || '' } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: userData, error: authError } = await callerClient.auth.getUser()
  if (authError || !userData.user) return respond({ error: 'Sessão inválida. Entre novamente.' }, 401)

  const { data: transactionId, error: requestError } = await callerClient.rpc(
    'request_professional_subscription_payment',
    { target_plan_id: planId },
  )
  if (requestError || typeof transactionId !== 'string') {
    console.error('Falha ao criar solicitação de pagamento de assinatura:', requestError)
    return respond({ error: requestError?.message || 'Não foi possível iniciar esta assinatura.' }, 409)
  }

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const [{ data: transaction, error: transactionError }, { data: plan, error: planError }] = await Promise.all([
    serviceClient
      .from('billing_transactions')
      .select('id, user_id, plan_id, transaction_type, amount_cents, currency, status, metadata')
      .eq('id', transactionId)
      .eq('user_id', userData.user.id)
      .maybeSingle(),
    serviceClient
      .from('billing_plans')
    .select('id, plan_code, name, account_type, plan_kind, monthly_price_cents, suggested_monthly_price_cents, active')
      .eq('id', planId)
      .maybeSingle(),
  ])
  if (transactionError || planError) {
    console.error('Falha ao validar a assinatura para checkout:', transactionError || planError)
    return respond({ error: 'Não foi possível validar a cobrança da assinatura.' }, 500)
  }
  if (!transaction
    || transaction.transaction_type !== 'subscription'
    || transaction.plan_id !== planId
    || transaction.amount_cents !== plan?.monthly_price_cents
    || !Number.isSafeInteger(transaction.amount_cents)
    || transaction.amount_cents <= 0
    || transaction.currency !== 'BRL'
    || !['pendente_pagamento', 'aguardando_confirmacao'].includes(transaction.status)
    || !plan?.active
    || plan.plan_kind !== 'paid') {
    return respond({ error: 'Não há uma cobrança pendente válida para este plano.' }, 409)
  }

  const metadata = transaction.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata as Record<string, unknown>
    : {}
  const savedCheckoutUrl = typeof metadata.checkout_url === 'string' ? metadata.checkout_url : ''
  if (typeof metadata.provider_preference_id === 'string' && isAllowedCheckoutUrl(savedCheckoutUrl)) {
    return respond({ checkout_url: savedCheckoutUrl, status: transaction.status })
  }

  const sitePath = new URL(siteUrl || '').pathname.replace(/\/+$/, '')
  const backUrl = new URL(`${sitePath}/minha-area/minha-conta`, siteOrigin)
  backUrl.searchParams.set('assinatura', 'retorno')
  const webhookUrl = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`
  const preferenceBody = {
    items: [{
      id: transaction.id,
      title: `Plano Mora Fácil ${plan.plan_code || plan.id}: ${plan.name} (lançamento/fundador)`,
      quantity: 1,
      unit_price: transaction.amount_cents / 100,
      currency_id: 'BRL',
    }],
    payer: mode === 'production' && userData.user.email ? { email: userData.user.email } : undefined,
    external_reference: transaction.id,
    metadata: {
      billing_transaction_id: transaction.id,
      account_type: plan.account_type,
      plan_id: plan.id,
      plan_code: plan.plan_code,
      pricing_basis: 'launch_founder',
    },
    notification_url: webhookUrl,
    back_urls: {
      success: backUrl.toString(),
      pending: backUrl.toString(),
      failure: backUrl.toString(),
    },
    auto_return: 'approved',
  }

  let preferenceResponse: Response
  try {
    preferenceResponse = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': `${transaction.id}:${checkoutConfigurationVersion}`,
      },
      body: JSON.stringify(preferenceBody),
    })
  } catch (error) {
    console.error('Falha ao criar checkout para assinatura:', error)
    return respond({ error: 'Não foi possível iniciar o pagamento da assinatura. Tente novamente.' }, 502)
  }

  const preference = await preferenceResponse.json().catch(() => null)
  if (!preferenceResponse.ok) {
    console.error('Mercado Pago recusou o checkout da assinatura:', preferenceResponse.status, preference?.message || '')
    return respond({ error: 'O Mercado Pago não conseguiu iniciar o pagamento. Tente novamente.' }, 502)
  }

  const checkoutUrl = mode === 'test'
    ? preference.sandbox_init_point || preference.init_point
    : preference.init_point
  if (typeof preference.id !== 'string'
    || typeof checkoutUrl !== 'string'
    || !isAllowedCheckoutUrl(checkoutUrl)) {
    console.error('Mercado Pago retornou uma URL de checkout de assinatura inválida.')
    return respond({ error: 'O Mercado Pago retornou uma resposta de checkout inválida.' }, 502)
  }

  const { data: updatedTransaction, error: recordError } = await serviceClient
    .from('billing_transactions')
    .update({
      status: 'aguardando_confirmacao',
      provider: 'mercado_pago',
      metadata: {
        ...metadata,
        checkout_configuration_version: checkoutConfigurationVersion,
        provider_preference_id: preference.id,
        checkout_url: checkoutUrl,
        plan_code: plan.plan_code,
        pricing_basis: 'launch_founder',
        founder_price_cents: transaction.amount_cents,
        suggested_monthly_price_cents: plan.suggested_monthly_price_cents,
      },
      updated_at: new Date().toISOString(),
    })
    .eq('id', transaction.id)
    .eq('user_id', userData.user.id)
    .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
    .select('id')
    .maybeSingle()
  if (recordError || !updatedTransaction) {
    console.error('Falha ao registrar checkout de assinatura:', recordError)
    return respond({ error: 'O checkout foi criado, mas não foi possível registrar a cobrança. Tente novamente.' }, 500)
  }

  return respond({ checkout_url: checkoutUrl, status: 'aguardando_confirmacao' })
})
