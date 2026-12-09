import { createClient } from 'npm:@supabase/supabase-js@2'

const PRICE_CENTS = 1990
const PIX_CODE_LIFETIME_MINUTES = 5
const MP_PIX_EXPIRATION_MINUTES = 31

const corsHeaders = {
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
}

const jsonResponse = (body: Record<string, unknown>, status = 200, headers: HeadersInit = {}) => new Response(
  JSON.stringify(body),
  { status, headers: { ...headers, 'Content-Type': 'application/json' } },
)

const isValidUuid = (value: unknown): value is string => (
  typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
)

const isExpiredPreference = (preference: Record<string, unknown>) => {
  const expirationDate = Date.parse(String(preference.expiration_date_to || ''))
  return preference.expires === true
    && Number.isFinite(expirationDate)
    && expirationDate <= Date.now()
}

const legacyPreferenceMatchesTransaction = (
  preference: Record<string, unknown>,
  preferenceId: string,
  transactionId: string,
  expectedCollectorId: string,
) => {
  const metadata = preference.metadata && typeof preference.metadata === 'object'
    ? preference.metadata as Record<string, unknown>
    : {}
  const items = Array.isArray(preference.items) ? preference.items : []
  return String(preference.id) === preferenceId
    && preference.external_reference === transactionId
    && (metadata.billing_transaction_id === undefined
      || metadata.billing_transaction_id === null
      || metadata.billing_transaction_id === transactionId)
    && (!expectedCollectorId || String(preference.collector_id) === expectedCollectorId)
    && items.some((item: Record<string, unknown>) => (
      item.id === transactionId
      && item.currency_id === 'BRL'
      && item.quantity === 1
      && Math.round(Number(item.unit_price) * 100) === PRICE_CENTS
    ))
}

const legacyPaymentMismatch = (
  payment: Record<string, unknown>,
  transactionId: string,
  preferenceId: string,
  mode: string,
  expectedCollectorId: string,
) => {
  if (!/^\d+$/.test(String(payment.id))) return 'Identificador de pagamento inválido.'
  if (payment.external_reference !== transactionId || String(payment.preference_id) !== preferenceId) {
    return 'O pagamento encontrado não corresponde ao checkout anterior deste anúncio.'
  }
  if (payment.currency_id !== 'BRL' || Math.round(Number(payment.transaction_amount) * 100) !== PRICE_CENTS) {
    return 'O valor do checkout anterior não corresponde ao destaque de R$ 19,90.'
  }
  if (payment.live_mode !== (mode === 'production')) return 'O checkout anterior pertence a outro ambiente do Mercado Pago.'
  if (expectedCollectorId && String(payment.collector_id) !== expectedCollectorId) {
    return 'O checkout anterior pertence a outra conta do Mercado Pago.'
  }
  return null
}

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

const onlyDigits = (value: string) => value.replace(/\D/g, '')

const isValidCpf = (value: string) => {
  const cpf = onlyDigits(value)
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
  const cnpj = onlyDigits(value)
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false
  const calculateDigit = (digits: string, weights: number[]) => {
    const remainder = digits.split('').reduce((sum, digit, index) => (
      sum + Number(digit) * weights[index]
    ), 0) % 11
    return remainder < 2 ? 0 : 11 - remainder
  }
  const firstDigit = calculateDigit(cnpj.slice(0, 12), [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])
  const secondDigit = calculateDigit(cnpj.slice(0, 12) + firstDigit, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])
  return cnpj.endsWith(`${firstDigit}${secondDigit}`)
}

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin')
  const siteUrl = Deno.env.get('MERCADO_PAGO_SITE_URL')
  let siteOrigin = ''
  try {
    const site = new URL(siteUrl || '')
    if (site.protocol === 'https:') siteOrigin = site.origin
  } catch {
    // Missing or malformed site configuration is returned as a checkout response below.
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

  let body: {
    listingId?: unknown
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

  const listingId = Number(body.listingId)
  const paymentMethod = body.paymentMethod
  const action = body.action
  if (!Number.isSafeInteger(listingId)
    || listingId <= 0
    || !['pix', 'credit_card'].includes(String(paymentMethod))
    || (paymentMethod === 'pix' && (!isValidUuid(body.attemptKey) || action))
    || (paymentMethod === 'credit_card' && !['card_config', 'card_payment'].includes(String(action)))) {
    return respond({ error: 'Anúncio ou forma de pagamento inválida.' }, 400)
  }
  if (paymentMethod === 'credit_card'
    && action === 'card_payment'
    && !isValidUuid(body.attemptKey)) {
    return respond({ error: 'A chave segura da tentativa de cartão é inválida.' }, 400)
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
  const [{ data: profile, error: profileError }, { data: listing, error: listingError }] = await Promise.all([
    serviceClient.from('user_profiles')
      .select('tipo_usuario, cpf, cnpj, nome_completo, nome_responsavel')
      .eq('user_id', userData.user.id)
      .maybeSingle(),
    serviceClient.from('listings')
      .select('id, user_id, title, status')
      .eq('id', listingId)
      .eq('user_id', userData.user.id)
      .maybeSingle(),
  ])
  if (profileError || listingError) {
    console.error('Falha ao validar a conta para compra de destaque:', profileError || listingError)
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
  let metadata = transaction.metadata && typeof transaction.metadata === 'object'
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

  const legacyCheckoutUrl = typeof metadata.checkout_url === 'string' ? metadata.checkout_url : ''
  const legacyPreferenceId = typeof metadata.provider_preference_id === 'string'
    ? metadata.provider_preference_id
    : ''
  if (legacyPreferenceId && paymentMethod !== 'pix') {
    if (!isAllowedCheckoutUrl(legacyCheckoutUrl)) {
      return respond({ error: 'O checkout anterior não possui um link válido. Tente novamente ou entre em contato com o suporte.' }, 409)
    }
    return respond({
      status: 'legacy_pending',
      checkout_url: legacyCheckoutUrl,
      transaction_id: transaction.id,
    })
  }

  if (legacyPreferenceId && paymentMethod === 'pix') {
    if (!/^[a-z0-9-]{1,128}$/i.test(legacyPreferenceId)) {
      return respond({ error: 'A cobrança anterior possui uma referência inválida e não pode ser substituída com segurança.' }, 409)
    }

    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim() || ''
    const inspectLegacyPayments = async () => {
      const searchUrl = new URL('https://api.mercadopago.com/v1/payments/search')
      searchUrl.searchParams.set('external_reference', transaction.id)
      searchUrl.searchParams.set('limit', '100')
      searchUrl.searchParams.set('sort', 'date_created')
      searchUrl.searchParams.set('criteria', 'desc')
      let response: Response
      try {
        response = await fetch(searchUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      } catch (error) {
        console.error('Falha ao consultar pagamentos do checkout anterior de destaque:', error)
        return { status: 'provider_error' as const }
      }
      if (!response.ok) return { status: 'provider_error' as const }

      const payload = await response.json().catch(() => null)
      const payments = Array.isArray(payload?.results) ? payload.results as Record<string, unknown>[] : null
      const total = Number(payload?.paging?.total)
      if (!payments || !Number.isSafeInteger(total) || total !== payments.length) {
        return { status: 'incomplete_results' as const }
      }

      let approvedPayment: Record<string, unknown> | null = null
      const activePayments: Record<string, unknown>[] = []
      for (const payment of payments) {
        const mismatch = legacyPaymentMismatch(
          payment,
          transaction.id,
          legacyPreferenceId,
          mode || '',
          expectedCollectorId,
        )
        if (mismatch) return { status: 'mismatched_payment' as const, reason: mismatch }
        if (payment.status === 'approved') {
          if (approvedPayment) return { status: 'multiple_approved_payments' as const }
          approvedPayment = payment
        } else if (['pending', 'in_process', 'authorized', 'in_mediation'].includes(String(payment.status))) {
          activePayments.push(payment)
        } else if (!['cancelled', 'canceled', 'rejected'].includes(String(payment.status))) {
          return { status: 'unknown_payment_status' as const }
        }
      }
      if (approvedPayment) return { status: 'approved' as const, payment: approvedPayment }
      return activePayments.length
        ? { status: 'active_payments' as const, payments: activePayments }
        : { status: 'no_active_payments' as const }
    }

    const expireLegacyPreference = async () => {
      const preferenceUrl = `https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(legacyPreferenceId)}`
      let response: Response
      try {
        response = await fetch(preferenceUrl, {
          headers: { Authorization: `Bearer ${accessToken}` },
        })
      } catch (error) {
        console.error('Falha ao consultar a preferência antiga de destaque:', error)
        return false
      }
      if (!response.ok) return false
      let preference = await response.json().catch(() => null)
      if (!preference || !legacyPreferenceMatchesTransaction(
        preference,
        legacyPreferenceId,
        transaction.id,
        expectedCollectorId,
      )) return false

      if (!isExpiredPreference(preference)) {
        const now = Date.now()
        try {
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
        } catch (error) {
          console.error('Falha ao expirar a preferência antiga de destaque:', error)
          return false
        }
        if (!response.ok) return false
        try {
          response = await fetch(preferenceUrl, {
            headers: { Authorization: `Bearer ${accessToken}` },
          })
        } catch (error) {
          console.error('Falha ao confirmar a expiração da preferência antiga de destaque:', error)
          return false
        }
        if (!response.ok) return false
        preference = await response.json().catch(() => null)
      }

      return Boolean(preference
        && legacyPreferenceMatchesTransaction(
          preference,
          legacyPreferenceId,
          transaction.id,
          expectedCollectorId,
        )
        && isExpiredPreference(preference))
    }

    const confirmLegacyPayment = async (payment: Record<string, unknown>) => {
      const selectedPaymentMethod = payment.payment_method_id === 'pix'
        ? 'pix'
        : payment.payment_type_id === 'credit_card'
          ? 'credit_card'
          : ''
      if (!selectedPaymentMethod) {
        return respond({ error: 'O checkout anterior já foi pago por um meio que exige conferência manual. Não foi gerado outro Pix.' }, 409)
      }
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: String(payment.id),
        selected_payment_method: selectedPaymentMethod,
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o pagamento encontrado no checkout anterior de destaque:', confirmationError.message)
        return respond({ error: 'O pagamento anterior foi identificado, mas não foi possível atualizar o anúncio.' }, 500)
      }
      await expireLegacyPreference()
      return respond({ status: 'paid', transaction_id: transaction.id })
    }

    const initialLegacyPayments = await inspectLegacyPayments()
    if (initialLegacyPayments.status === 'approved') {
      return await confirmLegacyPayment(initialLegacyPayments.payment)
    }
    if (initialLegacyPayments.status !== 'no_active_payments'
      && initialLegacyPayments.status !== 'active_payments') {
      console.error('Não foi possível verificar com segurança o checkout anterior de destaque:', initialLegacyPayments.status)
      return respond({
        error: initialLegacyPayments.status === 'mismatched_payment'
          ? initialLegacyPayments.reason
          : 'Não foi possível verificar a cobrança anterior. Tente novamente; nenhum novo Pix foi criado.',
      }, 409)
    }

    if (!await expireLegacyPreference()) {
      return respond({ error: 'Não foi possível encerrar o checkout anterior no Mercado Pago. Tente novamente; nenhum novo Pix foi criado.' }, 409)
    }

    if (initialLegacyPayments.status === 'active_payments') {
      for (const payment of initialLegacyPayments.payments) {
        let cancellationResponse: Response
        try {
          cancellationResponse = await fetch(
            `https://api.mercadopago.com/v1/payments/${encodeURIComponent(String(payment.id))}`,
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
                'X-Idempotency-Key': crypto.randomUUID(),
              },
              body: JSON.stringify({ status: 'cancelled' }),
            },
          )
        } catch (error) {
          console.error('Falha ao cancelar pagamento ativo do checkout anterior:', error)
          return respond({ error: 'Não foi possível cancelar a cobrança anterior no Mercado Pago. Tente novamente; nenhum novo Pix foi criado.' }, 502)
        }
        if (!cancellationResponse.ok) {
          return respond({ error: 'O Mercado Pago ainda não encerrou a cobrança anterior. Tente novamente; nenhum novo Pix foi criado.' }, 409)
        }
        const cancelledPayment = await cancellationResponse.json().catch(() => null)
        if (!['cancelled', 'canceled'].includes(String(cancelledPayment?.status))) {
          return respond({ error: 'O pagamento anterior ainda pode ser confirmado. Aguarde antes de gerar outro Pix.' }, 409)
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 5000))
    const finalLegacyPayments = await inspectLegacyPayments()
    if (finalLegacyPayments.status === 'approved') {
      return await confirmLegacyPayment(finalLegacyPayments.payment)
    }
    if (finalLegacyPayments.status !== 'no_active_payments') {
      console.error('A cobrança anterior permanece ativa ou não pôde ser conferida:', finalLegacyPayments.status)
      return respond({ error: 'A cobrança anterior ainda não foi encerrada com segurança. Tente novamente; nenhum novo Pix foi criado.' }, 409)
    }

    const { data: released, error: releaseError } = await serviceClient.rpc(
      'release_featured_listing_legacy_checkout',
      {
        target_transaction_id: transaction.id,
        target_listing_id: listingId,
        target_preference_id: legacyPreferenceId,
      },
    )
    if (releaseError) {
      console.error('Falha ao liberar a cobrança antiga de destaque:', releaseError.message)
      return respond({
        error: /release_featured_listing_legacy_checkout|schema cache|function .* does not exist/i.test(releaseError.message)
          ? 'O Supabase ainda não tem a migração de troca segura do checkout antigo. Aplique supabase/migrations/20261227_featured_legacy_pix_checkout.sql e tente novamente.'
          : 'O checkout anterior foi encerrado, mas não foi possível liberar a cobrança para gerar Pix. Tente novamente.',
      }, 500)
    }
    if (released !== true) {
      const { data: latestTransaction, error: latestTransactionError } = await serviceClient
        .from('billing_transactions')
        .select('status')
        .eq('id', transaction.id)
        .maybeSingle()
      if (latestTransactionError) {
        console.error('Falha ao conferir o estado da cobrança após a troca do checkout:', latestTransactionError.message)
        return respond({ error: 'Não foi possível confirmar o estado da cobrança anterior. Tente novamente.' }, 500)
      }
      if (latestTransaction?.status === 'pago') {
        return respond({ status: 'paid', transaction_id: transaction.id })
      }
      return respond({ error: 'A cobrança anterior mudou de estado e não pôde ser substituída com segurança.' }, 409)
    }

    for (const key of [
      'provider_preference_id',
      'checkout_url',
      'checkout_configuration_version',
      'requested_payment_method',
    ]) delete metadata[key]
  }

  if (paymentMethod === 'credit_card' && action === 'card_config') {
    if (transaction.payment_method === 'pix'
      && (metadata.pix_payment_id || metadata.requested_payment_method === 'pix')
      && !['cancelled', 'canceled', 'rejected'].includes(String(metadata.pix_status))) {
      return respond({ error: 'Já existe um Pix pendente para esta cobrança. Conclua ou encerre esse Pix antes de escolher o cartão.' }, 409)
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
    const previousAttemptKey = isValidUuid(metadata.card_payment_attempt_key)
      && !['rejected', 'cancelled', 'canceled'].includes(String(metadata.card_payment_status))
      ? metadata.card_payment_attempt_key
      : crypto.randomUUID()
    return respond({
      status: 'ready',
      transaction_id: transaction.id,
      attempt_key: previousAttemptKey,
      public_key: publicKey,
    })
  }

  const cardPayment = body.cardPayment
  if (paymentMethod === 'credit_card' && action === 'card_payment') {
    if (!userData.user.email) return respond({ error: 'Sua conta precisa ter um e-mail válido para pagar com cartão.' }, 400)
    if (transaction.payment_method === 'pix'
      && (metadata.pix_payment_id || metadata.requested_payment_method === 'pix')
      && !['cancelled', 'canceled', 'rejected'].includes(String(metadata.pix_status))) {
      return respond({ error: 'Já existe um Pix pendente para esta cobrança. Conclua ou encerre esse Pix antes de escolher o cartão.' }, 409)
    }

    const cardToken = typeof cardPayment?.token === 'string' ? cardPayment.token.trim() : ''
    const paymentMethodId = typeof cardPayment?.paymentMethodId === 'string' ? cardPayment.paymentMethodId.trim() : ''
    const issuerId = typeof cardPayment?.issuerId === 'string' ? cardPayment.issuerId.trim() : ''
    const cardholderName = typeof cardPayment?.cardholderName === 'string'
      ? cardPayment.cardholderName.trim().replace(/\s+/g, ' ')
      : ''
    const documentType = cardPayment?.identificationType
    const documentNumber = typeof cardPayment?.identificationNumber === 'string'
      ? onlyDigits(cardPayment.identificationNumber)
      : ''
    const validDocument = documentType === 'CPF'
      ? isValidCpf(documentNumber)
      : documentType === 'CNPJ' && isValidCnpj(documentNumber)
    const installments = Number(cardPayment?.installments)
    if (cardToken.length < 16
      || cardToken.length > 512
      || !/^[a-z0-9_-]{2,64}$/i.test(paymentMethodId)
      || !/^\d+$/.test(issuerId)
      || !Number.isSafeInteger(installments)
      || installments < 1
      || installments > 24
      || !validDocument
      || !cardholderName
      || cardholderName.length > 120) {
      return respond({ error: 'Confira o nome, o CPF ou CNPJ e os dados tokenizados do cartão antes de tentar novamente.' }, 400)
    }

    const { data: preparedAttempt, error: prepareError } = await serviceClient.rpc(
      'prepare_featured_listing_card_attempt',
      {
        target_transaction_id: transaction.id,
        target_listing_id: listingId,
        requested_attempt_key: body.attemptKey,
      },
    )
    if (prepareError) {
      console.error('Falha ao preparar uma tentativa de pagamento com cartão:', prepareError.message)
      return respond({ error: prepareError.message }, 409)
    }
    if (preparedAttempt !== body.attemptKey) {
      return respond({ error: 'A chave segura da tentativa de cartão não corresponde à solicitação.' }, 409)
    }

    const paymentBody = {
      transaction_amount: PRICE_CENTS / 100,
      token: cardToken,
      description: `Destaque de anúncio: ${listing.title || `#${listing.id}`}`,
      installments,
      payment_method_id: paymentMethodId,
      issuer_id: Number(issuerId),
      payer: {
        email: userData.user.email,
        first_name: cardholderName.split(' ')[0],
        last_name: cardholderName.split(' ').slice(1).join(' ') || cardholderName.split(' ')[0],
        identification: { type: documentType, number: documentNumber },
      },
      external_reference: transaction.id,
      notification_url: `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`,
      metadata: { billing_transaction_id: transaction.id, listing_id: listing.id, transaction_type: 'featured_listing' },
    }
    let cardResponse: Response
    try {
      cardResponse = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': String(body.attemptKey),
        },
        body: JSON.stringify(paymentBody),
      })
    } catch (error) {
      console.error('Falha de rede ao criar pagamento com cartão; a tentativa permanece reservada para retry idempotente:', error)
      return respond({ error: 'Não foi possível confirmar a resposta do Mercado Pago. Tente novamente sem alterar os dados do cartão.' }, 502)
    }

    const cardResult = await cardResponse.json().catch(() => null)
    if (!cardResponse.ok) {
      const causes = Array.isArray(cardResult?.cause) ? cardResult.cause : []
      const idempotencyConflict = cardResponse.status === 409
        || String(cardResult?.message || '').toLowerCase().includes('idempotency')
        || causes.some((cause: Record<string, unknown>) => (
          String(cause.code || '').toLowerCase().includes('idempotency')
          || String(cause.description || '').toLowerCase().includes('idempotency')
        ))
      if (idempotencyConflict || cardResponse.status >= 500) {
        console.error('Mercado Pago não confirmou a tentativa de cartão:', cardResponse.status)
        return respond({ error: 'Não foi possível confirmar a resposta do Mercado Pago. Repita a tentativa sem alterar os dados para evitar uma cobrança duplicada.' }, 502)
      }
      const { error: releaseError } = await serviceClient.rpc('release_featured_listing_card_attempt', {
        target_transaction_id: transaction.id,
        target_listing_id: listingId,
        target_attempt_key: body.attemptKey,
      })
      if (releaseError) {
        console.error('Falha ao liberar a tentativa de cartão recusada:', releaseError.message)
        return respond({ error: 'O Mercado Pago não aceitou a tentativa e não foi possível liberar a cobrança. Entre em contato com o suporte.' }, 500)
      }
      return respond({ status: 'rejected', message: 'O Mercado Pago não conseguiu processar este cartão. Confira os dados ou tente outro cartão.' })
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
      || Math.round(Number(cardResult?.transaction_amount) * 100) !== PRICE_CENTS
      || cardResult?.live_mode !== (mode === 'production')
      || (expectedCollectorId && String(cardResult?.collector_id) !== expectedCollectorId)) {
      console.error('Mercado Pago retornou dados incompatíveis para a tentativa de cartão.')
      if (/^\d+$/.test(paymentId) && cardResult?.external_reference === transaction.id) {
        const { error: recordMismatchError } = await serviceClient.rpc('record_featured_listing_card_attempt', {
          target_transaction_id: transaction.id,
          target_listing_id: listingId,
          target_attempt_key: body.attemptKey,
          external_payment_id: paymentId,
          external_payment_status: ['rejected', 'cancelled'].includes(externalStatus) ? externalStatus : 'in_process',
        })
        if (recordMismatchError) console.error('Falha ao reservar a resposta incompatível do Mercado Pago:', recordMismatchError.message)
      }
      return respond({ error: 'O pagamento retornou dados que não correspondem à cobrança. A tentativa foi bloqueada para evitar uma cobrança duplicada.' }, 502)
    }

    const { error: recordCardError } = await serviceClient.rpc('record_featured_listing_card_attempt', {
      target_transaction_id: transaction.id,
      target_listing_id: listingId,
      target_attempt_key: body.attemptKey,
      external_payment_id: paymentId,
      external_payment_status: externalStatus,
    })
    if (recordCardError) {
      console.error('Falha ao registrar o resultado do pagamento com cartão:', recordCardError.message)
      return respond({ error: 'O cartão foi enviado ao Mercado Pago, mas o sistema ainda não registrou a resposta. Tente novamente sem alterar os dados do cartão.' }, 500)
    }

    if (externalStatus === 'approved') {
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: paymentId,
        selected_payment_method: 'credit_card',
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o cartão aprovado imediatamente:', confirmationError.message)
        return respond({ status: 'pending', transaction_id: transaction.id })
      }
      return respond({ status: 'paid', transaction_id: transaction.id })
    }
    if (externalStatus === 'rejected' || externalStatus === 'cancelled') {
      return respond({ status: 'rejected', message: 'O pagamento não foi aprovado. Confira os dados ou tente outro cartão.' })
    }
    return respond({ status: 'pending', transaction_id: transaction.id })
  }

  if (paymentMethod !== 'pix') return respond({ error: 'Forma de pagamento inválida.' }, 400)
  if (!userData.user.email) return respond({ error: 'Sua conta precisa ter um e-mail válido para gerar o Pix.' }, 400)

  const documentType = profile?.tipo_usuario === 'imobiliaria' ? 'CNPJ' : 'CPF'
  const payerDocument = documentType === 'CNPJ'
    ? onlyDigits(typeof profile?.cnpj === 'string' ? profile.cnpj : '')
    : onlyDigits(typeof profile?.cpf === 'string' ? profile.cpf : '')
  const validPayerDocument = documentType === 'CNPJ' ? isValidCnpj(payerDocument) : isValidCpf(payerDocument)
  if (!validPayerDocument) {
    return respond({ error: `Complete um ${documentType} válido em Minha Conta antes de gerar o Pix.` }, 400)
  }

  const storedPaymentId = typeof metadata.pix_payment_id === 'string' ? metadata.pix_payment_id : ''
  const storedQrCode = typeof metadata.pix_qr_code === 'string' ? metadata.pix_qr_code : ''
  const storedQrCodeBase64 = typeof metadata.pix_qr_code_base64 === 'string' ? metadata.pix_qr_code_base64 : ''
  const storedExpiresAt = typeof metadata.pix_expires_at === 'string' ? metadata.pix_expires_at : ''
  if (storedPaymentId && storedQrCode && storedQrCodeBase64 && Date.parse(storedExpiresAt) > Date.now()) {
    return respond({
      status: 'pending',
      transaction_id: transaction.id,
      payment_id: storedPaymentId,
      qr_code: storedQrCode,
      qr_code_base64: storedQrCodeBase64,
      expires_at: storedExpiresAt,
    })
  }

  let replacedPaymentId: string | null = null
  if (storedPaymentId) {
    let previousResponse: Response
    try {
      previousResponse = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(storedPaymentId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      )
    } catch (error) {
      console.error('Falha ao consultar o Pix anterior do destaque:', error)
      return respond({ error: 'Não foi possível verificar o Pix anterior. Tente novamente.' }, 502)
    }
    if (!previousResponse.ok) {
      console.error('Mercado Pago recusou a consulta do Pix anterior:', previousResponse.status)
      return respond({ error: 'Não foi possível verificar o Pix anterior antes de gerar outro.' }, 502)
    }
    const previousPayment = await previousResponse.json()
    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
    if (String(previousPayment.id) !== storedPaymentId
      || previousPayment.external_reference !== transaction.id
      || previousPayment.payment_method_id !== 'pix'
      || previousPayment.currency_id !== 'BRL'
      || Math.round(Number(previousPayment.transaction_amount) * 100) !== PRICE_CENTS
      || previousPayment.live_mode !== (mode === 'production')
      || (expectedCollectorId && String(previousPayment.collector_id) !== expectedCollectorId)) {
      console.error('Os dados do Pix anterior não correspondem à transação local.')
      return respond({ error: 'O Pix anterior não corresponde a esta cobrança.' }, 409)
    }
    if (previousPayment.status === 'approved') {
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: storedPaymentId,
        selected_payment_method: 'pix',
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o Pix anterior aprovado:', confirmationError.message)
        return respond({ error: 'O pagamento foi aprovado, mas não foi possível atualizar o anúncio.' }, 500)
      }
      return respond({ status: 'paid', transaction_id: transaction.id })
    }

    let releasedStatus: string
    if (['pending', 'in_process'].includes(previousPayment.status)) {
      let cancellationResponse: Response
      try {
        cancellationResponse = await fetch(
          `https://api.mercadopago.com/v1/payments/${encodeURIComponent(storedPaymentId)}`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'X-Idempotency-Key': crypto.randomUUID(),
            },
            body: JSON.stringify({ status: 'cancelled' }),
          },
        )
      } catch (error) {
        console.error('Falha ao encerrar o Pix expirado do destaque:', error)
        return respond({ error: 'Não foi possível encerrar o Pix expirado. Tente novamente.' }, 502)
      }
      if (!cancellationResponse.ok) {
        console.error('Mercado Pago recusou o cancelamento do Pix expirado:', cancellationResponse.status)
        return respond({ error: 'O Pix anterior ainda não foi encerrado pelo Mercado Pago. Aguarde e tente novamente.' }, 409)
      }
      const cancelledPayment = await cancellationResponse.json()
      if (!['cancelled', 'canceled'].includes(cancelledPayment.status)) {
        return respond({ error: 'O Pix anterior ainda não foi encerrado. Aguarde antes de gerar outro.' }, 409)
      }
      releasedStatus = cancelledPayment.status
    } else if (['cancelled', 'canceled', 'rejected'].includes(previousPayment.status)) {
      releasedStatus = previousPayment.status
    } else {
      return respond({ error: 'O Pix anterior ainda está sendo processado. Aguarde a confirmação antes de gerar outro.' }, 409)
    }

    const { error: releaseError } = await serviceClient.rpc('release_featured_listing_pix_attempt', {
      target_transaction_id: transaction.id,
      target_listing_id: listingId,
      external_payment_id: storedPaymentId,
      external_payment_status: releasedStatus,
    })
    if (releaseError) {
      console.error('Falha ao registrar o encerramento do Pix anterior:', releaseError.message)
      return respond({ error: 'O Pix anterior foi encerrado, mas não foi possível liberar a nova tentativa. Tente novamente.' }, 500)
    }
    replacedPaymentId = storedPaymentId
  } else if (transaction.payment_method === 'credit_card'
    && !['rejected', 'cancelled', 'canceled'].includes(String(metadata.card_payment_status))) {
    return respond({ error: 'Já existe um cartão em processamento para esta cobrança. Aguarde a confirmação antes de gerar um Pix.' }, 409)
  }

  const { data: attemptData, error: attemptError } = await serviceClient.rpc('prepare_featured_listing_pix_attempt', {
    target_transaction_id: transaction.id,
    target_listing_id: listingId,
    requested_attempt_key: body.attemptKey,
    replaced_payment_id: replacedPaymentId,
  })
  if (attemptError) {
    console.error('Falha ao preparar uma tentativa Pix para o destaque:', attemptError.message)
    return respond({ error: attemptError.message }, 409)
  }
  const attempt = Array.isArray(attemptData) ? attemptData[0] : attemptData
  if (!attempt) return respond({ error: 'O servidor não retornou os dados da tentativa Pix.' }, 500)
  if (attempt.already_paid) return respond({ status: 'paid', transaction_id: transaction.id })
  if (!isValidUuid(attempt.attempt_key)) {
    return respond({ error: 'A chave segura da tentativa Pix é inválida.' }, 500)
  }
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

  const providerExpiresAt = new Date(Date.now() + MP_PIX_EXPIRATION_MINUTES * 60 * 1000)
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
        transaction_amount: PRICE_CENTS / 100,
        description: `Destaque de anúncio: ${listing.title || `#${listing.id}`}`,
        payment_method_id: 'pix',
        payer: {
          email: userData.user.email,
          identification: { type: documentType, number: payerDocument },
        },
        external_reference: transaction.id,
        notification_url: `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`,
        date_of_expiration: providerExpiresAt.toISOString(),
        metadata: { billing_transaction_id: transaction.id, listing_id: listing.id, transaction_type: 'featured_listing' },
      }),
    })
  } catch (error) {
    console.error('Falha ao criar pagamento Pix do destaque:', error)
    return respond({ error: 'Não foi possível gerar o Pix. Tente novamente.' }, 502)
  }

  const pixPayment = await pixResponse.json().catch(() => null)
  if (!pixResponse.ok) {
    console.error('Mercado Pago recusou a criação do Pix de destaque:', pixResponse.status, pixPayment?.message || '')
    return respond({ error: 'O Mercado Pago não conseguiu gerar o Pix. Tente novamente.' }, 502)
  }

  const paymentId = String(pixPayment?.id || '')
  const qrData = pixPayment?.point_of_interaction?.transaction_data
  const qrCode = typeof qrData?.qr_code === 'string' ? qrData.qr_code.trim() : ''
  const qrCodeBase64 = typeof qrData?.qr_code_base64 === 'string' ? qrData.qr_code_base64.trim() : ''
  const actualProviderExpiration = new Date(pixPayment?.date_of_expiration || providerExpiresAt)
  const displayExpiration = new Date(Math.min(
    Date.now() + PIX_CODE_LIFETIME_MINUTES * 60 * 1000,
    actualProviderExpiration.getTime() - 60 * 1000,
  ))
  const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
  if (!/^\d+$/.test(paymentId)
    || pixPayment.external_reference !== transaction.id
    || pixPayment.payment_method_id !== 'pix'
    || !['pending', 'in_process', 'approved'].includes(pixPayment.status)
    || pixPayment.currency_id !== 'BRL'
    || Math.round(Number(pixPayment.transaction_amount) * 100) !== PRICE_CENTS
    || pixPayment.live_mode !== (mode === 'production')
    || !qrCode
    || !qrCodeBase64
    || !Number.isFinite(actualProviderExpiration.getTime())
    || actualProviderExpiration <= new Date()
    || displayExpiration <= new Date()
    || (expectedCollectorId && String(pixPayment.collector_id) !== expectedCollectorId)) {
    console.error('Mercado Pago retornou dados Pix incompatíveis ou incompletos para o destaque.')
    return respond({ error: 'O Mercado Pago retornou dados Pix inválidos.' }, 502)
  }

  const { error: recordPixError } = await serviceClient.rpc('record_featured_listing_pix_attempt', {
    target_transaction_id: transaction.id,
    target_listing_id: listingId,
    target_attempt_key: attempt.attempt_key,
    external_payment_id: paymentId,
    external_payment_status: pixPayment.status,
    qr_code: qrCode,
    qr_code_base64: qrCodeBase64,
    expires_at: displayExpiration.toISOString(),
    provider_expires_at: actualProviderExpiration.toISOString(),
  })
  if (recordPixError) {
    console.error('Falha ao registrar os dados do Pix do destaque:', recordPixError.message)
    return respond({ error: 'O Pix foi iniciado, mas não foi possível registrar os dados. Tente novamente.' }, 500)
  }

  if (pixPayment.status === 'approved') {
    const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
      target_transaction_id: transaction.id,
      external_payment_id: paymentId,
      selected_payment_method: 'pix',
    })
    if (confirmationError) {
      console.error('Falha ao confirmar o Pix aprovado imediatamente:', confirmationError.message)
      return respond({ error: 'O pagamento foi aprovado, mas não foi possível atualizar o anúncio.' }, 500)
    }
  }

  return respond({
    status: pixPayment.status === 'approved' ? 'paid' : 'pending',
    transaction_id: transaction.id,
    payment_id: paymentId,
    qr_code: qrCode,
    qr_code_base64: qrCodeBase64,
    expires_at: displayExpiration.toISOString(),
  })
})
