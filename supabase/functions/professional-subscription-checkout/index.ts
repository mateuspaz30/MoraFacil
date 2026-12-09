import { createClient } from 'npm:@supabase/supabase-js@2'

const checkoutConfigurationVersion = 'professional-subscription-v2'
const pixCodeLifetimeMinutes = 5
const mercadoPagoPixExpirationMinutes = 30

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

const isValidUuid = (value: unknown): value is string => (
  typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
)

const isValidCpf = (value: string) => {
  const cpf = value.replace(/\D/g, '')
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false
  const checkDigit = (length: number) => {
    const sum = cpf.slice(0, length).split('').reduce((total, digit, index) => (
      total + Number(digit) * (length + 1 - index)
    ), 0)
    const remainder = (sum * 10) % 11
    return remainder === 10 ? 0 : remainder
  }
  return checkDigit(9) === Number(cpf[9]) && checkDigit(10) === Number(cpf[10])
}

const isValidCnpj = (value: string) => {
  const cnpj = value.replace(/\D/g, '')
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false
  const calculateDigit = (length: number) => {
    const weights = length === 12
      ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
      : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]
    const sum = cnpj.slice(0, length).split('').reduce((total, digit, index) => (
      total + Number(digit) * weights[index]
    ), 0)
    const remainder = sum % 11
    return remainder < 2 ? 0 : 11 - remainder
  }
  return calculateDigit(12) === Number(cnpj[12]) && calculateDigit(13) === Number(cnpj[13])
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

  let body: {
    planId?: unknown
    billingPeriod?: unknown
    transactionId?: unknown
    paymentMethod?: unknown
    attemptKey?: unknown
    action?: unknown
    cardPayment?: {
      token?: unknown
      paymentMethodId?: unknown
      issuerId?: unknown
      installments?: unknown
      identificationType?: unknown
      identificationNumber?: unknown
      cardholderName?: unknown
    }
  }
  try {
    body = await request.json()
  } catch {
    return respond({ error: 'Corpo da solicitação inválido.' }, 400)
  }
  const planId = typeof body.planId === 'string' ? body.planId.trim() : ''
  const billingPeriod = typeof body.billingPeriod === 'string' ? body.billingPeriod : 'monthly'
  const paymentMethod = typeof body.paymentMethod === 'string' ? body.paymentMethod : ''
  const action = typeof body.action === 'string' ? body.action : ''
  const targetTransactionId = typeof body.transactionId === 'string' ? body.transactionId : ''
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(planId)) {
    return respond({ error: 'Plano inválido.' }, 400)
  }
  if (paymentMethod && !['pix', 'credit_card'].includes(paymentMethod)) {
    return respond({ error: 'Forma de pagamento inválida.' }, 400)
  }
  if (!['monthly', 'quarterly', 'annual'].includes(billingPeriod)) {
    return respond({ error: 'Periodicidade de cobrança inválida.' }, 400)
  }
  const isPixManagementAction = ['expire_pix', 'replace_pix'].includes(action)
  if ((isPixManagementAction && (paymentMethod || !isValidUuid(targetTransactionId)))
    || (action && !isPixManagementAction
      && (paymentMethod !== 'credit_card' || !['card_config', 'card_payment'].includes(action)))
    || (paymentMethod === 'pix' && (!isValidUuid(body.attemptKey) || action))
    || (paymentMethod === 'credit_card' && !['card_config', 'card_payment'].includes(action))) {
    return respond({ error: 'A solicitação de pagamento está inválida.' }, 400)
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: request.headers.get('Authorization') || '' } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: userData, error: authError } = await callerClient.auth.getUser()
  if (authError || !userData.user) return respond({ error: 'Sessão inválida. Entre novamente.' }, 401)

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  if (isPixManagementAction) {
    const [{ data: transaction, error: transactionError }, { data: subscription, error: subscriptionError }] = await Promise.all([
      serviceClient
        .from('billing_transactions')
        .select('id, user_id, plan_id, transaction_type, amount_cents, currency, status, payment_method, provider, created_at, metadata')
        .eq('id', targetTransactionId)
        .eq('user_id', userData.user.id)
        .maybeSingle(),
      serviceClient
        .from('user_subscriptions')
        .select('pending_plan_id, pending_billing_period')
        .eq('user_id', userData.user.id)
        .maybeSingle(),
    ])
    if (transactionError || subscriptionError) {
      console.error('Falha ao carregar o Pix expirado da assinatura:', transactionError || subscriptionError)
      return respond({ error: 'Não foi possível verificar o Pix da assinatura.' }, 500)
    }
    if (!transaction
      || transaction.transaction_type !== 'subscription'
      || transaction.plan_id !== planId) {
      return respond({ error: 'A cobrança Pix não corresponde à assinatura selecionada.' }, 404)
    }
    const metadata = transaction.metadata && typeof transaction.metadata === 'object'
      ? transaction.metadata as Record<string, unknown>
      : {}
    if (transaction.status === 'pago') return respond({ status: 'paid', transaction_id: transaction.id })
    if (transaction.status === 'cancelado'
      && (metadata.pix_expired_at || metadata.checkout_expired_at)) {
      return respond({ status: 'expired', transaction_id: transaction.id })
    }
    if (!['pendente_pagamento', 'aguardando_confirmacao'].includes(transaction.status)
      || subscription?.pending_plan_id !== planId
      || (subscription?.pending_billing_period || 'monthly') !== billingPeriod
      || (metadata.billing_period || 'monthly') !== billingPeriod) {
      return respond({ error: 'O checkout não está mais pendente para esta assinatura.' }, 409)
    }
    if (action === 'replace_pix' && transaction.payment_method !== 'pix') {
      return respond({ error: 'A cobrança pendente não é um Pix que possa ser substituído.' }, 409)
    }

    const hasExternalCheckout = [
      'provider_preference_id',
      'pix_payment_id',
      'pix_attempt_key',
      'card_payment_id',
      'card_payment_attempt_key',
    ].some((key) => Boolean(metadata[key]))
    if (transaction.payment_method === null && transaction.provider === null && !hasExternalCheckout) {
      const createdAt = Date.parse(transaction.created_at)
      if (!Number.isFinite(createdAt)) {
        return respond({ error: 'Não foi possível verificar quando o checkout foi iniciado.' }, 409)
      }
      if (createdAt > Date.now() - 5 * 60 * 1000) {
        return respond({ status: 'pending', transaction_id: transaction.id })
      }
      const { data: expiryStatus, error: expiryError } = await serviceClient.rpc(
        'expire_professional_subscription_pix',
        { target_transaction_id: transaction.id },
      )
      if (expiryError) {
        console.error('Falha ao liberar a assinatura após um checkout abandonado:', {
          code: expiryError.code,
          message: expiryError.message,
          details: expiryError.details,
          hint: expiryError.hint,
        })
        return respond({ error: 'O checkout abandonado não pôde ser liberado.' }, 500)
      }
      if (!['expired', 'paid', 'pending'].includes(expiryStatus)) {
        console.error('O banco retornou um estado desconhecido para o checkout abandonado.')
        return respond({ error: 'Não foi possível confirmar o estado do checkout.' }, 500)
      }
      return respond({ status: expiryStatus, transaction_id: transaction.id })
    }

    if (transaction.payment_method !== 'pix') {
      return respond({ error: 'O checkout possui uma tentativa de pagamento ativa e não pode ser encerrado.' }, 409)
    }

    const paymentId = typeof metadata.pix_payment_id === 'string' ? metadata.pix_payment_id : ''
    const pixExpiresAt = typeof metadata.pix_expires_at === 'string'
      ? Date.parse(metadata.pix_expires_at)
      : Number.NaN
    if (!/^\d+$/.test(paymentId) || !Number.isFinite(pixExpiresAt)) {
      return respond({ error: 'O Pix não contém os dados necessários para verificar sua expiração.' }, 409)
    }
    if (action === 'expire_pix' && pixExpiresAt > Date.now()) {
      return respond({ status: 'pending', transaction_id: transaction.id })
    }

    let paymentResponse: Response
    try {
      paymentResponse = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      )
    } catch (error) {
      console.error('Falha ao consultar o Pix expirado da assinatura:', error)
      return respond({ error: 'Não foi possível verificar o Pix expirado. Tente novamente.' }, 502)
    }
    if (!paymentResponse.ok) {
      console.error('Mercado Pago recusou a consulta do Pix expirado da assinatura:', paymentResponse.status)
      return respond({ error: 'Não foi possível verificar o Pix antes de liberar o plano.' }, 502)
    }
    const payment = await paymentResponse.json()
    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
    if (String(payment.id) !== paymentId
      || payment.external_reference !== transaction.id
      || payment.payment_method_id !== 'pix'
      || payment.currency_id !== 'BRL'
      || Math.round(Number(payment.transaction_amount) * 100) !== transaction.amount_cents
      || payment.live_mode !== (mode === 'production')
      || (expectedCollectorId && String(payment.collector_id) !== expectedCollectorId)) {
      console.error('Mercado Pago retornou dados incompatíveis para o Pix expirado da assinatura.')
      return respond({ error: 'O Pix retornou dados que não correspondem à cobrança.' }, 502)
    }
    if (payment.status === 'approved') {
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: paymentId,
        selected_payment_method: 'pix',
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o Pix aprovado durante a expiração:', confirmationError)
        return respond({ error: 'O Pix foi pago, mas não foi possível atualizar a assinatura.' }, 500)
      }
      return respond({ status: 'paid', transaction_id: transaction.id })
    }
    if (['pending', 'in_process'].includes(payment.status)) {
      let cancellationResponse: Response
      try {
        cancellationResponse = await fetch(
          `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'X-Idempotency-Key': `professional-subscription-pix-expire:${paymentId}`,
            },
            body: JSON.stringify({ status: 'cancelled' }),
          },
        )
      } catch (error) {
        console.error('Falha ao cancelar o Pix expirado da assinatura:', error)
        return respond({ error: 'Não foi possível cancelar o Pix expirado. Tente novamente.' }, 502)
      }
      if (!cancellationResponse.ok) {
        console.error('Mercado Pago recusou o cancelamento do Pix expirado da assinatura:', cancellationResponse.status)
        return respond({ error: 'O Pix ainda não foi encerrado pelo Mercado Pago. Tente novamente.' }, 409)
      }
      const cancelledPayment = await cancellationResponse.json()
      if (cancelledPayment.status === 'approved') {
        const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
          target_transaction_id: transaction.id,
          external_payment_id: paymentId,
          selected_payment_method: 'pix',
        })
        if (confirmationError) {
          console.error('Falha ao confirmar o Pix aprovado durante o cancelamento:', confirmationError)
          return respond({ error: 'O Pix foi pago, mas não foi possível atualizar a assinatura.' }, 500)
        }
        return respond({ status: 'paid', transaction_id: transaction.id })
      }
      if (!['cancelled', 'canceled'].includes(cancelledPayment.status)) {
        return respond({ error: 'O Pix ainda não foi encerrado pelo Mercado Pago.' }, 409)
      }
    } else if (!['cancelled', 'canceled', 'rejected'].includes(payment.status)) {
      return respond({ error: 'O Pix ainda está sendo processado pelo Mercado Pago.' }, 409)
    }

    if (action === 'replace_pix') {
      const replacementTime = new Date().toISOString()
      const { data: updatedTransaction, error: updateError } = await serviceClient
        .from('billing_transactions')
        .update({
          metadata: {
            ...metadata,
            pix_expires_at: replacementTime,
            pix_replaced_at: replacementTime,
            pix_status: 'replaced',
          },
          updated_at: replacementTime,
        })
        .eq('id', transaction.id)
        .eq('user_id', userData.user.id)
        .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
        .select('id')
        .maybeSingle()
      if (updateError) {
        console.error('Falha ao preparar o Pix cancelado para substituição:', updateError)
        return respond({ error: 'O Pix foi cancelado, mas não foi possível liberar a nova opção.' }, 500)
      }
      if (!updatedTransaction) {
        const { data: latestTransaction, error: latestTransactionError } = await serviceClient
          .from('billing_transactions')
          .select('status')
          .eq('id', transaction.id)
          .eq('user_id', userData.user.id)
          .maybeSingle()
        if (latestTransactionError) {
          console.error('Falha ao confirmar o estado do Pix após o cancelamento:', latestTransactionError)
          return respond({ error: 'Não foi possível confirmar o estado do Pix cancelado.' }, 500)
        }
        if (latestTransaction?.status === 'pago') {
          return respond({ status: 'paid', transaction_id: transaction.id })
        }
        return respond({ error: 'O Pix mudou de estado durante a substituição. Atualize a página e tente novamente.' }, 409)
      }
    }

    const { data: expiryStatus, error: expiryError } = await serviceClient.rpc(
      'expire_professional_subscription_pix',
      { target_transaction_id: transaction.id },
    )
    if (expiryError) {
      console.error('Falha ao resetar a assinatura após expirar o Pix:', expiryError)
      return respond({ error: 'O Pix foi encerrado, mas não foi possível liberar a assinatura.' }, 500)
    }
    if (!['expired', 'paid', 'pending'].includes(expiryStatus)) {
      console.error('O banco retornou um estado de expiração desconhecido para o Pix da assinatura.')
      return respond({ error: 'Não foi possível confirmar o estado do Pix expirado.' }, 500)
    }
    if (action === 'replace_pix' && expiryStatus === 'expired') {
      return respond({ status: 'replaced', transaction_id: transaction.id })
    }
    return respond({ status: expiryStatus, transaction_id: transaction.id })
  }

  const { data: transactionId, error: requestError } = await callerClient.rpc(
    'request_professional_subscription_payment',
    { target_plan_id: planId, target_billing_period: billingPeriod },
  )
  if (requestError || typeof transactionId !== 'string') {
    console.error('Falha ao criar solicitação de pagamento de assinatura:', requestError)
    return respond({ error: requestError?.message || 'Não foi possível iniciar esta assinatura.' }, 409)
  }

  const [{ data: transaction, error: transactionError }, { data: plan, error: planError }] = await Promise.all([
    serviceClient
      .from('billing_transactions')
      .select('id, user_id, plan_id, transaction_type, amount_cents, currency, status, payment_method, metadata')
      .eq('id', transactionId)
      .eq('user_id', userData.user.id)
      .maybeSingle(),
    serviceClient
      .from('billing_plans')
    .select('id, plan_code, name, account_type, plan_kind, monthly_price_cents, quarterly_price_cents, annual_price_cents, suggested_monthly_price_cents, active')
      .eq('id', planId)
      .maybeSingle(),
  ])
  if (transactionError || planError) {
    console.error('Falha ao validar a assinatura para checkout:', transactionError || planError)
    return respond({ error: 'Não foi possível validar a cobrança da assinatura.' }, 500)
  }
  const periodPriceCents = billingPeriod === 'quarterly'
    ? plan?.quarterly_price_cents
    : billingPeriod === 'annual'
      ? plan?.annual_price_cents
      : plan?.monthly_price_cents
  const metadata = transaction?.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata as Record<string, unknown>
    : {}
  if (!transaction
    || transaction.transaction_type !== 'subscription'
    || transaction.plan_id !== planId
    || transaction.amount_cents !== periodPriceCents
    || (metadata.billing_period || 'monthly') !== billingPeriod
    || !Number.isSafeInteger(transaction.amount_cents)
    || transaction.amount_cents <= 0
    || transaction.currency !== 'BRL'
    || !['pendente_pagamento', 'aguardando_confirmacao'].includes(transaction.status)
    || !plan?.active
    || plan.plan_kind !== 'paid') {
    return respond({ error: 'Não há uma cobrança pendente válida para este plano.' }, 409)
  }

  if (paymentMethod === 'credit_card' && body.action === 'card_config') {
    if (metadata.provider_preference_id) {
      return respond({ error: 'Há um checkout anterior do Mercado Pago aguardando confirmação. Para evitar uma cobrança duplicada, finalize ou encerre essa tentativa antes de escolher outro meio de pagamento.' }, 409)
    }
    if (transaction.payment_method === 'pix'
      || metadata.pix_payment_id
      || metadata.pix_attempt_key
      || metadata.requested_payment_method === 'pix') {
      return respond({ error: 'Já existe um Pix pendente para esta assinatura. Pague-o ou aguarde o vencimento antes de escolher o cartão.' }, 409)
    }
    if (['pending', 'in_process', 'approved'].includes(String(metadata.card_payment_status))) {
      return respond({ status: 'pending', transaction_id: transaction.id })
    }
    const publicKey = Deno.env.get('MERCADO_PAGO_PUBLIC_KEY')?.trim()
    if (!publicKey
      || (mode === 'test' && !publicKey.startsWith('TEST-'))
      || (mode === 'production' && !publicKey.startsWith('APP_USR-'))) {
      console.error('MERCADO_PAGO_PUBLIC_KEY ausente ou incompatível com o modo configurado.')
      return respond({ error: 'O pagamento com cartão ainda não está configurado no servidor.' }, 503)
    }
    return respond({ status: 'ready', public_key: publicKey })
  }

  if (paymentMethod === 'credit_card' && body.action === 'card_payment') {
    const attemptKey = body.attemptKey
    const cardPayment = body.cardPayment
    const cardToken = typeof cardPayment?.token === 'string' ? cardPayment.token.trim() : ''
    const paymentMethodId = typeof cardPayment?.paymentMethodId === 'string' ? cardPayment.paymentMethodId.trim() : ''
    const issuerId = typeof cardPayment?.issuerId === 'string' ? cardPayment.issuerId.trim() : ''
    const cardholderName = typeof cardPayment?.cardholderName === 'string'
      ? cardPayment.cardholderName.trim().replace(/\s+/g, ' ')
      : ''
    const payerDocument = typeof cardPayment?.identificationNumber === 'string'
      ? cardPayment.identificationNumber.replace(/\D/g, '')
      : ''
    const installments = Number(cardPayment?.installments)
    const { data: payerProfile, error: payerProfileError } = await serviceClient
      .from('user_profiles')
      .select('tipo_usuario, cpf, cnpj')
      .eq('user_id', userData.user.id)
      .maybeSingle()
    if (payerProfileError || !payerProfile) {
      console.error('Falha ao carregar o documento do pagador da assinatura:', payerProfileError)
      return respond({ error: 'Não foi possível validar o documento cadastrado para esta conta.' }, 500)
    }
    const payerDocumentType = payerProfile.tipo_usuario === 'imobiliaria' ? 'CNPJ' : 'CPF'
    const payerDocumentIsValid = payerDocumentType === 'CNPJ'
      ? isValidCnpj(payerDocument)
      : isValidCpf(payerDocument)
    if (!isValidUuid(attemptKey)
      || cardToken.length < 16
      || cardToken.length > 512
      || !/^[a-z0-9_-]{2,64}$/i.test(paymentMethodId)
      || !/^\d+$/.test(issuerId)
      || !Number.isSafeInteger(installments)
      || installments < 1
      || installments > 24
      || cardPayment?.identificationType !== payerDocumentType
      || !payerDocumentIsValid
      || (payerDocumentType === 'CNPJ' && payerDocument !== payerProfile.cnpj)
      || !cardholderName
      || cardholderName.length > 120
      || !userData.user.email) {
      return respond({ error: `Confira o nome, o ${payerDocumentType} cadastrado e os dados tokenizados do cartão antes de tentar novamente.` }, 400)
    }

    const { data: preparedAttempt, error: prepareError } = await serviceClient.rpc(
      'prepare_professional_subscription_card_attempt',
      {
        target_transaction_id: transaction.id,
        target_plan_id: planId,
        requested_attempt_key: attemptKey,
      },
    )
    if (prepareError || preparedAttempt !== attemptKey) {
      console.error('Falha ao preparar o pagamento de assinatura com cartão:', prepareError)
      return respond({ error: prepareError?.message || 'Não foi possível preparar o pagamento com cartão.' }, 409)
    }

    let cardResponse: Response
    try {
      cardResponse = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': attemptKey,
        },
        body: JSON.stringify({
          transaction_amount: transaction.amount_cents / 100,
          token: cardToken,
          description: `Assinatura Mora Fácil ${plan.plan_code || plan.id}: ${plan.name} (${billingPeriod})`,
          installments,
          payment_method_id: paymentMethodId,
          issuer_id: Number(issuerId),
          payer: {
            email: userData.user.email,
            first_name: cardholderName.split(' ')[0],
            last_name: cardholderName.split(' ').slice(1).join(' ') || cardholderName.split(' ')[0],
            identification: { type: payerDocumentType, number: payerDocument },
          },
          external_reference: transaction.id,
          notification_url: `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`,
          metadata: { billing_transaction_id: transaction.id, plan_id: plan.id, plan_code: plan.plan_code, billing_period: billingPeriod },
        }),
      })
    } catch (error) {
      console.error('Falha de rede ao criar pagamento de assinatura com cartão:', error)
      return respond({ error: 'Não foi possível confirmar a resposta do Mercado Pago. Tente novamente sem alterar os dados do cartão.' }, 502)
    }
    const cardResult = await cardResponse.json().catch(() => null)
    if (!cardResponse.ok) {
      console.error('Mercado Pago recusou o pagamento da assinatura com cartão:', cardResponse.status)
      const causes = Array.isArray(cardResult?.cause) ? cardResult.cause : []
      const idempotencyConflict = cardResponse.status === 409
        || String(cardResult?.message || '').toLowerCase().includes('idempotency')
        || causes.some((cause: Record<string, unknown>) => (
          String(cause.code || '').toLowerCase().includes('idempotency')
          || String(cause.description || '').toLowerCase().includes('idempotency')
        ))
      if (idempotencyConflict || cardResponse.status >= 500) {
        return respond({ error: 'Não foi possível confirmar a resposta do Mercado Pago. Repita a tentativa sem alterar os dados para evitar uma cobrança duplicada.' }, 502)
      }
      const { error: releaseError } = await serviceClient.rpc('release_professional_subscription_card_attempt', {
        target_transaction_id: transaction.id,
        target_plan_id: planId,
        target_attempt_key: attemptKey,
      })
      if (releaseError) {
        console.error('Falha ao liberar a tentativa recusada de cartão:', releaseError)
        return respond({ error: 'O Mercado Pago não aceitou o cartão e não foi possível liberar a tentativa. Entre em contato com o suporte.' }, 500)
      }
      return respond({
        status: 'rejected',
        message: 'O Mercado Pago não conseguiu processar este cartão. Confira os dados ou tente outro cartão.',
      })
    }

    const paymentId = String(cardResult?.id || '')
    const externalStatus = ['pending', 'in_process', 'approved', 'rejected', 'cancelled'].includes(cardResult?.status)
      ? cardResult.status
      : 'in_process'
    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
    if (!/^\d+$/.test(paymentId)
      || cardResult?.external_reference !== transaction.id
      || cardResult?.payment_type_id !== 'credit_card'
      || cardResult?.payment_method_id !== paymentMethodId
      || cardResult?.currency_id !== 'BRL'
      || Math.round(Number(cardResult?.transaction_amount) * 100) !== transaction.amount_cents
      || cardResult?.live_mode !== (mode === 'production')
      || (expectedCollectorId && String(cardResult?.collector_id) !== expectedCollectorId)) {
      console.error('Mercado Pago retornou dados incompatíveis para pagamento de assinatura.')
      if (/^\d+$/.test(paymentId) && cardResult?.external_reference === transaction.id) {
        const { error: recordMismatchError } = await serviceClient.rpc('record_professional_subscription_card_attempt', {
          target_transaction_id: transaction.id,
          target_plan_id: planId,
          target_attempt_key: attemptKey,
          external_payment_id: paymentId,
          external_payment_status: externalStatus === 'rejected' || externalStatus === 'cancelled'
            ? externalStatus
            : 'in_process',
        })
        if (recordMismatchError) console.error('Falha ao reservar a resposta incompatível do Mercado Pago:', recordMismatchError)
      }
      return respond({ error: 'O pagamento retornou dados que não correspondem à cobrança. A tentativa foi bloqueada para evitar uma cobrança duplicada.' }, 502)
    }

    const { error: recordCardError } = await serviceClient.rpc('record_professional_subscription_card_attempt', {
      target_transaction_id: transaction.id,
      target_plan_id: planId,
      target_attempt_key: attemptKey,
      external_payment_id: paymentId,
      external_payment_status: externalStatus,
    })
    if (recordCardError) {
      console.error('Falha ao registrar pagamento de assinatura com cartão:', recordCardError)
      return respond({ error: 'O cartão foi enviado ao Mercado Pago, mas o sistema ainda não registrou a resposta. Tente novamente sem alterar os dados do cartão.' }, 500)
    }
    if (externalStatus === 'approved') {
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: paymentId,
        selected_payment_method: 'credit_card',
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o cartão aprovado da assinatura:', confirmationError)
        return respond({ status: 'pending', transaction_id: transaction.id })
      }
      return respond({ status: 'paid', transaction_id: transaction.id })
    }
    if (externalStatus === 'rejected' || externalStatus === 'cancelled') {
      return respond({ status: 'rejected', message: 'O pagamento não foi aprovado. Confira os dados ou tente outro cartão.' })
    }
    return respond({ status: 'pending', transaction_id: transaction.id })
  }

  if (paymentMethod === 'pix') {
    if (!userData.user.email) {
      return respond({ error: 'Sua conta precisa ter um e-mail válido para gerar o Pix.' }, 400)
    }
    const { data: profile, error: profileError } = await serviceClient
      .from('user_profiles')
      .select('tipo_usuario, cpf, cnpj')
      .eq('user_id', userData.user.id)
      .maybeSingle()
    if (profileError) {
      console.error('Falha ao carregar o documento do pagador para pagamento Pix da assinatura:', profileError)
      return respond({ error: 'Não foi possível validar os dados necessários para o Pix.' }, 500)
    }
    const payerDocumentType = profile?.tipo_usuario === 'imobiliaria' ? 'CNPJ' : 'CPF'
    const storedPayerDocument = payerDocumentType === 'CNPJ' ? profile?.cnpj : profile?.cpf
    const payerDocument = typeof storedPayerDocument === 'string'
      ? storedPayerDocument.replace(/\D/g, '')
      : ''
    const payerDocumentIsValid = payerDocumentType === 'CNPJ'
      ? isValidCnpj(payerDocument)
      : isValidCpf(payerDocument)
    if (!payerDocumentIsValid) {
      return respond({ error: `Complete um ${payerDocumentType} válido em Minha Conta antes de gerar o Pix.` }, 400)
    }

    const { data: attemptData, error: attemptError } = await serviceClient.rpc('prepare_professional_subscription_pix_attempt', {
      target_transaction_id: transaction.id,
      target_plan_id: planId,
      requested_attempt_key: body.attemptKey,
    })
    if (attemptError) {
      console.error('Falha ao preparar o Pix de assinatura:', attemptError)
      return respond({ error: attemptError.message || 'Não foi possível preparar o pagamento Pix.' }, 409)
    }
    const attempt = Array.isArray(attemptData) ? attemptData[0] : attemptData
    if (!attempt) return respond({ error: 'O servidor não retornou os dados da tentativa Pix.' }, 500)
    if (attempt.already_paid) return respond({ status: 'paid', transaction_id: transaction.id })
    if (!isValidUuid(attempt.attempt_key)) return respond({ error: 'A chave segura da tentativa Pix é inválida.' }, 500)
    if (attempt.qr_code && attempt.qr_code_base64 && attempt.expires_at) {
      return respond({
        status: 'pending',
        transaction_id: transaction.id,
        payment_id: attempt.previous_payment_id,
        qr_code: attempt.qr_code,
        qr_code_base64: attempt.qr_code_base64,
        expires_at: attempt.expires_at,
      })
    }

    if (attempt.previous_payment_id) {
      let previousPaymentResponse: Response
      try {
        previousPaymentResponse = await fetch(
          `https://api.mercadopago.com/v1/payments/${encodeURIComponent(attempt.previous_payment_id)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        )
      } catch (error) {
        console.error('Falha ao consultar o Pix anterior de assinatura:', error)
        return respond({ error: 'Não foi possível verificar o Pix anterior. Tente novamente.' }, 502)
      }
      if (!previousPaymentResponse.ok) {
        console.error('Mercado Pago recusou a consulta do Pix anterior de assinatura:', previousPaymentResponse.status)
        return respond({ error: 'Não foi possível verificar o Pix anterior antes de gerar outro.' }, 502)
      }
      const previousPayment = await previousPaymentResponse.json()
      const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
      if (String(previousPayment.id) !== attempt.previous_payment_id
        || previousPayment.external_reference !== transaction.id
        || previousPayment.payment_method_id !== 'pix'
        || previousPayment.currency_id !== 'BRL'
        || Math.round(Number(previousPayment.transaction_amount) * 100) !== transaction.amount_cents
        || previousPayment.live_mode !== (mode === 'production')
        || (expectedCollectorId && String(previousPayment.collector_id) !== expectedCollectorId)) {
        console.error('O Pix anterior não corresponde à transação de assinatura.')
        return respond({ error: 'O Pix anterior não corresponde a esta cobrança.' }, 409)
      }
      if (previousPayment.status === 'approved') {
        const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
          target_transaction_id: transaction.id,
          external_payment_id: attempt.previous_payment_id,
          selected_payment_method: 'pix',
        })
        if (confirmationError) {
          console.error('Falha ao confirmar o Pix anterior aprovado da assinatura:', confirmationError)
          return respond({ error: 'O pagamento foi aprovado, mas não foi possível atualizar a assinatura.' }, 500)
        }
        return respond({ status: 'paid', transaction_id: transaction.id })
      }
      if (['pending', 'in_process'].includes(previousPayment.status)) {
        const previousExpiration = new Date(attempt.expires_at || '').getTime()
        if (!Number.isFinite(previousExpiration) || previousExpiration > Date.now()) {
          return respond({ error: 'O Pix anterior ainda está válido. Aguarde os cinco minutos ou pague o código antes de gerar outro.' }, 409)
        }
        let cancellationResponse: Response
        try {
          cancellationResponse = await fetch(
            `https://api.mercadopago.com/v1/payments/${encodeURIComponent(attempt.previous_payment_id)}`,
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': `professional-subscription-pix-expire:${attempt.previous_payment_id}`,
              },
              body: JSON.stringify({ status: 'cancelled' }),
            },
          )
        } catch (error) {
          console.error('Falha ao encerrar Pix expirado da assinatura:', error)
          return respond({ error: 'Não foi possível encerrar o Pix expirado. Tente novamente.' }, 502)
        }
        if (!cancellationResponse.ok) {
          console.error('Mercado Pago recusou o cancelamento do Pix expirado da assinatura:', cancellationResponse.status)
          return respond({ error: 'O Pix anterior ainda não foi encerrado pelo Mercado Pago. Aguarde e tente novamente.' }, 409)
        }
        const cancelledPayment = await cancellationResponse.json()
        if (!['cancelled', 'canceled'].includes(cancelledPayment.status)) {
          return respond({ error: 'O Pix anterior ainda não foi encerrado. Aguarde antes de gerar outro.' }, 409)
        }
      } else if (!['cancelled', 'canceled', 'rejected'].includes(previousPayment.status)) {
        return respond({ error: 'O Pix anterior ainda está sendo processado. Aguarde a confirmação antes de gerar outro.' }, 409)
      }
    }

    const providerExpiresAt = new Date(Date.now() + mercadoPagoPixExpirationMinutes * 60 * 1000)
    let pixResponse: Response
    try {
      pixResponse = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': attempt.attempt_key,
        },
        body: JSON.stringify({
          transaction_amount: transaction.amount_cents / 100,
          description: `Assinatura Mora Fácil ${plan.plan_code || plan.id}: ${plan.name} (${billingPeriod})`,
          payment_method_id: 'pix',
          payer: {
            email: userData.user.email,
            identification: { type: payerDocumentType, number: payerDocument },
          },
          external_reference: transaction.id,
          notification_url: `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`,
          date_of_expiration: providerExpiresAt.toISOString(),
          metadata: { billing_transaction_id: transaction.id, plan_id: plan.id, plan_code: plan.plan_code, billing_period: billingPeriod },
        }),
      })
    } catch (error) {
      console.error('Falha ao criar Pix de assinatura:', error)
      return respond({ error: 'Não foi possível gerar o Pix. Tente novamente.' }, 502)
    }
    const pixPayment = await pixResponse.json().catch(() => null)
    if (!pixResponse.ok) {
      console.error('Mercado Pago recusou a criação do Pix da assinatura:', pixResponse.status)
      return respond({ error: 'O Mercado Pago não conseguiu gerar o Pix. Tente novamente.' }, 502)
    }
    const qrData = pixPayment?.point_of_interaction?.transaction_data
    const qrCode = typeof qrData?.qr_code === 'string' ? qrData.qr_code.trim() : ''
    const qrCodeBase64 = typeof qrData?.qr_code_base64 === 'string' ? qrData.qr_code_base64.trim() : ''
    const parsedExpiration = new Date(pixPayment?.date_of_expiration || providerExpiresAt)
    if (!Number.isFinite(parsedExpiration.getTime()) || parsedExpiration <= new Date()
      || !/^\d+$/.test(String(pixPayment?.id))
      || pixPayment.external_reference !== transaction.id
      || pixPayment.payment_method_id !== 'pix'
      || !['pending', 'approved'].includes(pixPayment.status)
      || pixPayment.currency_id !== 'BRL'
      || Math.round(Number(pixPayment.transaction_amount) * 100) !== transaction.amount_cents
      || pixPayment.live_mode !== (mode === 'production')
      || !qrCode
      || !qrCodeBase64) {
      console.error('Mercado Pago retornou dados Pix incompatíveis para assinatura.')
      return respond({ error: 'O Mercado Pago retornou dados Pix inválidos.' }, 502)
    }
    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
    if (expectedCollectorId && String(pixPayment.collector_id) !== expectedCollectorId) {
      console.error('Mercado Pago criou o Pix da assinatura para outra conta recebedora.')
      return respond({ error: 'O Pix foi criado para uma conta Mercado Pago inesperada.' }, 502)
    }

    const paymentExpiresAt = new Date(Date.now() + pixCodeLifetimeMinutes * 60 * 1000).toISOString()
    const { error: recordPixError } = await serviceClient.rpc('record_professional_subscription_pix_payment', {
      target_transaction_id: transaction.id,
      target_plan_id: planId,
      target_attempt_key: attempt.attempt_key,
      external_payment_id: String(pixPayment.id),
      pix_code: qrCode,
      pix_code_base64: qrCodeBase64,
      pix_expiration: paymentExpiresAt,
    })
    if (recordPixError) {
      console.error('Falha ao registrar Pix de assinatura:', recordPixError)
      return respond({ error: 'O Pix foi iniciado, mas não foi possível registrar os dados. Tente novamente.' }, 500)
    }
    if (pixPayment.status === 'approved') {
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: String(pixPayment.id),
        selected_payment_method: 'pix',
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o Pix aprovado da assinatura:', confirmationError)
        return respond({ error: 'O pagamento foi aprovado, mas não foi possível atualizar a assinatura.' }, 500)
      }
      return respond({ status: 'paid', transaction_id: transaction.id })
    }
    return respond({
      status: 'pending',
      transaction_id: transaction.id,
      payment_id: String(pixPayment.id),
      qr_code: qrCode,
      qr_code_base64: qrCodeBase64,
      expires_at: paymentExpiresAt,
    })
  }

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
      title: `Plano Mora Fácil ${plan.plan_code || plan.id}: ${plan.name} (${billingPeriod})`,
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
      billing_period: billingPeriod,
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
        billing_period: billingPeriod,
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
