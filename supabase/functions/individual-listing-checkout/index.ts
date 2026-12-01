import { createClient } from 'npm:@supabase/supabase-js@2'

const checkoutConfigurationVersion = 'payment-types-v2'
const pixCodeLifetimeMinutes = 5
const mercadoPagoPixExpirationMinutes = 31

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

Deno.serve(async (request) => {
  const origin = request.headers.get('Origin')
  const siteUrl = Deno.env.get('MERCADO_PAGO_SITE_URL')
  let siteOrigin = ''
  try {
    const site = new URL(siteUrl || '')
    if (site.protocol === 'https:') siteOrigin = site.origin
  } catch {
    // The configuration error is returned below as a normal checkout response.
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
    listingId?: number
    paymentMethod?: string
    attemptKey?: string
    action?: string
    cardPayment?: {
      token?: string
      paymentMethodId?: string
      issuerId?: string
      installments?: number
      identificationType?: string
      identificationNumber?: string
      cardholderName?: string
    }
  }
  try {
    body = await request.json()
  } catch {
    return respond({ error: 'Corpo da solicitação inválido.' }, 400)
  }

  const listingId = Number(body.listingId)
  const paymentMethod = body.paymentMethod
  if (!Number.isSafeInteger(listingId) || listingId <= 0
    || !['pix', 'credit_card'].includes(paymentMethod || '')
    || (paymentMethod === 'pix' && (!isValidUuid(body.attemptKey) || body.action))
    || (paymentMethod === 'credit_card' && !['card_config', 'card_payment'].includes(body.action || ''))) {
    return respond({ error: 'Anúncio ou forma de pagamento inválida.' }, 400)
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
  const [{ data: profile, error: profileError }, { data: listing, error: listingError }, { data: transaction, error: transactionError }] = await Promise.all([
    serviceClient.from('user_profiles').select('tipo_usuario, cpf').eq('user_id', userData.user.id).maybeSingle(),
    serviceClient.from('listings').select('id, user_id, title, billing_status').eq('id', listingId).eq('user_id', userData.user.id).maybeSingle(),
    serviceClient
      .from('billing_transactions')
      .select('id, user_id, listing_id, transaction_type, amount_cents, currency, status, payment_method, metadata')
      .eq('listing_id', listingId)
      .eq('user_id', userData.user.id)
      .in('transaction_type', ['individual_listing', 'individual_reactivation'])
      .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ])
  if (profileError || listingError || transactionError) {
    console.error('Falha ao validar a cobrança individual:', profileError || listingError || transactionError)
    return respond({ error: 'Não foi possível validar a cobrança do anúncio.' }, 500)
  }
  if (profile?.tipo_usuario !== 'pessoa_fisica' || !listing || !transaction
    || transaction.amount_cents !== 490 || transaction.currency !== 'BRL'
    || !['pendente_pagamento', 'aguardando_confirmacao'].includes(listing.billing_status)) {
    return respond({ error: 'Não há uma cobrança de R$ 4,90 válida para este anúncio.' }, 409)
  }

  const storedMetadata = transaction.metadata && typeof transaction.metadata === 'object'
    ? transaction.metadata as Record<string, unknown>
    : {}
  if (paymentMethod === 'credit_card' && body.action === 'card_config') {
    if (storedMetadata.provider_preference_id
      || transaction.payment_method === 'pix'
      || storedMetadata.pix_payment_id
      || storedMetadata.pix_attempt_key
      || storedMetadata.requested_payment_method === 'pix') {
      return respond({ error: 'Já existe uma tentativa de pagamento pendente para esta cobrança. Conclua ou encerre essa tentativa antes de escolher o cartão.' }, 409)
    }
    if (['pending', 'in_process', 'approved'].includes(String(storedMetadata.card_payment_status))) {
      return respond({ status: 'pending', transaction_id: transaction.id })
    }

    const publicKey = Deno.env.get('MERCADO_PAGO_PUBLIC_KEY')?.trim()
    if (!publicKey
      || (mode === 'test' && !publicKey.startsWith('TEST-'))
      || (mode === 'production' && !publicKey.startsWith('APP_USR-'))) {
      console.error('MERCADO_PAGO_PUBLIC_KEY ausente ou incompatível com o modo configurado.')
      return respond({ error: 'O pagamento com cartão ainda não está configurado no servidor.' }, 503)
    }
    if (transaction.status === 'aguardando_confirmacao'
      && transaction.payment_method === 'credit_card'
      && isValidUuid(storedMetadata.card_payment_attempt_key)) {
      return respond({
        status: 'retry',
        transaction_id: transaction.id,
        attempt_key: storedMetadata.card_payment_attempt_key,
        public_key: publicKey,
      })
    }
    return respond({ status: 'ready', public_key: publicKey })
  }

  if (paymentMethod === 'credit_card' && body.action === 'card_payment') {
    const retryingReservedAttempt = storedMetadata.card_payment_attempt_key === body.attemptKey
      && !['rejected', 'cancelled'].includes(String(storedMetadata.card_payment_status))
    const cardPayment = body.cardPayment
    const cardToken = typeof cardPayment?.token === 'string' ? cardPayment.token.trim() : ''
    const paymentMethodId = typeof cardPayment?.paymentMethodId === 'string'
      ? cardPayment.paymentMethodId.trim()
      : ''
    const issuerId = typeof cardPayment?.issuerId === 'string' ? cardPayment.issuerId.trim() : ''
    const cardholderName = typeof cardPayment?.cardholderName === 'string'
      ? cardPayment.cardholderName.trim().replace(/\s+/g, ' ')
      : ''
    const payerCpf = typeof cardPayment?.identificationNumber === 'string'
      ? cardPayment.identificationNumber.replace(/\D/g, '')
      : ''
    const installments = Number(cardPayment?.installments)
    if (!isValidUuid(body.attemptKey)
      || cardToken.length < 16
      || cardToken.length > 512
      || !/^[a-z0-9_-]{2,64}$/i.test(paymentMethodId)
      || !/^\d+$/.test(issuerId)
      || !Number.isSafeInteger(installments)
      || installments < 1
      || installments > 24
      || cardPayment?.identificationType !== 'CPF'
      || !isValidCpf(payerCpf)
      || !cardholderName
      || cardholderName.length > 120
      || !userData.user.email) {
      return respond({ error: 'Confira o nome, o CPF e os dados tokenizados do cartão antes de tentar novamente.' }, 400)
    }
    if (storedMetadata.provider_preference_id
      || transaction.payment_method === 'pix'
      || storedMetadata.pix_payment_id
      || storedMetadata.pix_attempt_key
      || storedMetadata.requested_payment_method === 'pix') {
      return respond({ error: 'Já existe uma tentativa de pagamento pendente para esta cobrança. Conclua ou encerre essa tentativa antes de escolher o cartão.' }, 409)
    }

    const { data: preparedAttempt, error: prepareError } = await serviceClient.rpc(
      'prepare_individual_listing_card_attempt',
      {
        target_transaction_id: transaction.id,
        target_listing_id: listingId,
        requested_attempt_key: body.attemptKey,
      },
    )
    if (prepareError) {
      console.error('Falha ao preparar uma tentativa de pagamento com cartão:', prepareError.message)
      return respond({ error: prepareError.message.includes('Já existe')
        ? prepareError.message
        : 'Não foi possível preparar o pagamento com cartão. Tente novamente.' }, 409)
    }
    if (preparedAttempt !== body.attemptKey) {
      return respond({ error: 'A chave segura da tentativa de cartão não corresponde à solicitação.' }, 409)
    }

    const paymentBody = {
      transaction_amount: transaction.amount_cents / 100,
      token: cardToken,
      description: transaction.transaction_type === 'individual_reactivation'
        ? `Renovação do anúncio: ${listing.title}`
        : `Publicação do anúncio: ${listing.title}`,
      installments,
      payment_method_id: paymentMethodId,
      issuer_id: Number(issuerId),
      payer: {
        email: userData.user.email,
        first_name: cardholderName.split(' ')[0],
        last_name: cardholderName.split(' ').slice(1).join(' ') || cardholderName.split(' ')[0],
        identification: { type: 'CPF', number: payerCpf },
      },
      external_reference: transaction.id,
      notification_url: `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`,
      metadata: { billing_transaction_id: transaction.id, listing_id: listing.id },
    }

    let cardResponse: Response
    try {
      cardResponse = await fetch('https://api.mercadopago.com/v1/payments', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': body.attemptKey,
        },
        body: JSON.stringify(paymentBody),
      })
    } catch {
      console.error('Falha de rede ao criar pagamento com cartão; a tentativa permanece reservada para retry idempotente.')
      return respond({ error: 'Não foi possível confirmar a resposta do Mercado Pago. Tente novamente sem alterar os dados do cartão.' }, 502)
    }

    const cardResult = await cardResponse.json().catch(() => null)
    if (!cardResponse.ok) {
      console.error('Mercado Pago recusou a criação do pagamento com cartão:', cardResponse.status)
      const causes = Array.isArray(cardResult?.cause) ? cardResult.cause : []
      const idempotencyConflict = cardResponse.status === 409
        || String(cardResult?.message || '').toLowerCase().includes('idempotency')
        || causes.some((cause: Record<string, unknown>) => (
          String(cause.code || '').toLowerCase().includes('idempotency')
          || String(cause.description || '').toLowerCase().includes('idempotency')
        ))
      if (retryingReservedAttempt || idempotencyConflict || cardResponse.status >= 500) {
        return respond({ error: 'Não foi possível confirmar a resposta do Mercado Pago. Repita a tentativa sem alterar os dados para evitar uma cobrança duplicada.' }, 502)
      }
      const { error: releaseError } = await serviceClient.rpc('release_individual_listing_card_attempt', {
        target_transaction_id: transaction.id,
        target_listing_id: listingId,
        target_attempt_key: body.attemptKey,
      })
      if (releaseError) {
        console.error('Falha ao liberar a tentativa de cartão recusada antes da criação do pagamento:', releaseError.message)
        return respond({ error: 'O Mercado Pago não aceitou a tentativa e não foi possível liberar a cobrança. Entre em contato com o suporte.' }, 500)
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
      console.error('Mercado Pago retornou dados incompatíveis para a tentativa de cartão.')
      if (/^\d+$/.test(paymentId) && cardResult?.external_reference === transaction.id) {
        const { error: recordMismatchError } = await serviceClient.rpc('record_individual_listing_card_attempt', {
          target_transaction_id: transaction.id,
          target_listing_id: listingId,
          target_attempt_key: body.attemptKey,
          external_payment_id: paymentId,
          external_payment_status: externalStatus === 'rejected' || externalStatus === 'cancelled'
            ? externalStatus
            : 'in_process',
        })
        if (recordMismatchError) console.error('Falha ao reservar a resposta incompatível do Mercado Pago:', recordMismatchError.message)
      }
      return respond({ error: 'O pagamento retornou dados que não correspondem à cobrança. A tentativa foi bloqueada para evitar uma cobrança duplicada.' }, 502)
    }

    const { error: recordCardError } = await serviceClient.rpc('record_individual_listing_card_attempt', {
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
      return respond({
        status: 'rejected',
        message: 'O pagamento não foi aprovado. Confira os dados ou tente outro cartão.',
      })
    }
    return respond({ status: 'pending', transaction_id: transaction.id })
  }

  if (paymentMethod === 'credit_card') {
    return respond({ error: 'O cartão deve ser processado pelo formulário seguro do Mora Fácil.' }, 400)
  }

  if (paymentMethod === 'pix') {
    if (!userData.user.email) {
      return respond({ error: 'Sua conta precisa ter um e-mail válido para gerar o Pix.' }, 400)
    }
    const payerCpf = typeof profile?.cpf === 'string' ? profile.cpf.replace(/\D/g, '') : ''
    if (payerCpf.length !== 11) {
      return respond({ error: 'Complete seu CPF em Minha Conta antes de gerar o Pix.' }, 400)
    }

    const { data: attemptData, error: attemptError } = await serviceClient.rpc('prepare_individual_listing_pix_attempt', {
      target_transaction_id: transaction.id,
      target_listing_id: listingId,
      requested_attempt_key: body.attemptKey,
    })
    if (attemptError) {
      console.error('Falha ao preparar uma tentativa Pix:', attemptError)
      return respond({ error: 'Não foi possível preparar o pagamento Pix. Tente novamente.' }, 500)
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

    if (attempt.previous_payment_id) {
      let previousPaymentResponse: Response
      try {
        previousPaymentResponse = await fetch(
          `https://api.mercadopago.com/v1/payments/${encodeURIComponent(attempt.previous_payment_id)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        )
      } catch (error) {
        console.error('Falha ao consultar o Pix anterior:', error)
        return respond({ error: 'Não foi possível verificar se o Pix anterior expirou. Tente novamente.' }, 502)
      }
      if (!previousPaymentResponse.ok) {
        console.error('Mercado Pago recusou a consulta do Pix anterior:', previousPaymentResponse.status)
        return respond({ error: 'Não foi possível verificar o Pix anterior antes de gerar outro.' }, 502)
      }
      const previousPayment = await previousPaymentResponse.json()
      const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
      if (String(previousPayment.id) !== attempt.previous_payment_id
        || previousPayment.external_reference !== transaction.id
        || previousPayment.payment_method_id !== 'pix'
        || previousPayment.currency_id !== 'BRL'
        || Math.round(Number(previousPayment.transaction_amount) * 100) !== 490
        || previousPayment.live_mode !== (mode === 'production')
        || (expectedCollectorId && String(previousPayment.collector_id) !== expectedCollectorId)) {
        console.error('Os dados do Pix anterior não correspondem à transação local.')
        return respond({ error: 'O Pix anterior não corresponde a esta cobrança.' }, 409)
      }
      if (previousPayment.status === 'approved') {
        const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
          target_transaction_id: transaction.id,
          external_payment_id: attempt.previous_payment_id,
          selected_payment_method: 'pix',
        })
        if (confirmationError) {
          console.error('Falha ao confirmar o Pix anterior aprovado:', confirmationError)
          return respond({ error: 'O pagamento foi aprovado, mas não foi possível atualizar o anúncio.' }, 500)
        }
        return respond({ status: 'paid', transaction_id: transaction.id })
      }

      if (['pending', 'in_process'].includes(previousPayment.status)) {
        const previousExpiration = new Date(previousPayment.date_of_expiration || attempt.expires_at || '').getTime()
        if (!Number.isFinite(previousExpiration) || previousExpiration > Date.now()) {
          return respond({ error: 'O Pix anterior ainda está válido. Aguarde o vencimento antes de gerar outro.' }, 409)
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
                'X-Idempotency-Key': crypto.randomUUID(),
              },
              body: JSON.stringify({ status: 'cancelled' }),
            },
          )
        } catch (error) {
          console.error('Falha ao encerrar o Pix expirado:', error)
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
      } else if (!['cancelled', 'canceled', 'rejected'].includes(previousPayment.status)) {
        return respond({ error: 'O Pix anterior ainda está sendo processado. Aguarde a confirmação antes de gerar outro.' }, 409)
      }
    }

    const expiresAt = new Date(Date.now() + mercadoPagoPixExpirationMinutes * 60 * 1000)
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
          description: transaction.transaction_type === 'individual_reactivation'
            ? `Renovação do anúncio: ${listing.title}`
            : `Publicação do anúncio: ${listing.title}`,
          payment_method_id: 'pix',
          payer: {
            email: userData.user.email,
            identification: { type: 'CPF', number: payerCpf },
          },
          external_reference: transaction.id,
          notification_url: `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`,
          date_of_expiration: expiresAt.toISOString(),
          metadata: { billing_transaction_id: transaction.id, listing_id: listing.id },
        }),
      })
    } catch (error) {
      console.error('Falha ao criar pagamento Pix:', error)
      return respond({ error: 'Não foi possível gerar o Pix. Tente novamente.' }, 502)
    }
    const pixPayment = await pixResponse.json().catch(() => null)
    if (!pixResponse.ok) {
      console.error('Mercado Pago recusou a criação do Pix:', pixResponse.status, pixPayment?.message || '')
      return respond({ error: 'O Mercado Pago não conseguiu gerar o Pix. Tente novamente.' }, 502)
    }

    const qrData = pixPayment?.point_of_interaction?.transaction_data
    const qrCode = typeof qrData?.qr_code === 'string' ? qrData.qr_code.trim() : ''
    const qrCodeBase64 = typeof qrData?.qr_code_base64 === 'string' ? qrData.qr_code_base64.trim() : ''
    const parsedExpiration = new Date(pixPayment?.date_of_expiration || expiresAt)
    if (!Number.isFinite(parsedExpiration.getTime()) || parsedExpiration <= new Date()) {
      console.error('Mercado Pago retornou uma expiração Pix inválida.')
      return respond({ error: 'O Mercado Pago retornou um prazo Pix inválido.' }, 502)
    }
    const paymentExpiresAt = new Date(Date.now() + pixCodeLifetimeMinutes * 60 * 1000).toISOString()
    if (!pixPayment
      || !/^\d+$/.test(String(pixPayment.id))
      || pixPayment.external_reference !== transaction.id
      || pixPayment.payment_method_id !== 'pix'
      || !['pending', 'approved'].includes(pixPayment.status)
      || pixPayment.currency_id !== 'BRL'
      || Math.round(Number(pixPayment.transaction_amount) * 100) !== transaction.amount_cents
      || pixPayment.live_mode !== (mode === 'production')
      || !qrCode
      || !qrCodeBase64) {
      console.error('Mercado Pago retornou dados Pix incompatíveis ou incompletos.')
      return respond({ error: 'O Mercado Pago retornou dados Pix inválidos.' }, 502)
    }

    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim()
    if (expectedCollectorId && String(pixPayment.collector_id) !== expectedCollectorId) {
      console.error('Mercado Pago criou o Pix para outra conta recebedora.')
      return respond({ error: 'O Pix foi criado para uma conta Mercado Pago inesperada.' }, 502)
    }

    const { error: recordPixError } = await serviceClient.rpc('record_individual_listing_pix_payment', {
      target_transaction_id: transaction.id,
      target_listing_id: listingId,
      target_attempt_key: attempt.attempt_key,
      external_payment_id: String(pixPayment.id),
      pix_code: qrCode,
      pix_code_base64: qrCodeBase64,
      pix_expiration: paymentExpiresAt,
    })
    if (recordPixError) {
      console.error('Falha ao registrar os dados do Pix:', recordPixError)
      return respond({ error: 'O Pix foi iniciado, mas não foi possível registrar os dados. Tente novamente.' }, 500)
    }

    if (pixPayment.status === 'approved') {
      const { error: confirmationError } = await serviceClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: String(pixPayment.id),
        selected_payment_method: 'pix',
      })
      if (confirmationError) {
        console.error('Falha ao confirmar o Pix aprovado imediatamente:', confirmationError)
        return respond({ error: 'O pagamento foi aprovado, mas não foi possível atualizar o anúncio.' }, 500)
      }
    }

    return respond({
      status: pixPayment.status,
      transaction_id: transaction.id,
      payment_id: String(pixPayment.id),
      qr_code: qrCode,
      qr_code_base64: qrCodeBase64,
      expires_at: paymentExpiresAt,
    })
  }

  if (storedMetadata.checkout_configuration_version === checkoutConfigurationVersion
    && typeof storedMetadata.provider_preference_id === 'string') {
    if (storedMetadata.requested_payment_method !== paymentMethod) {
      return respond({ error: 'Já existe um checkout iniciado com outra forma de pagamento para este anúncio.' }, 409)
    }
    if (typeof storedMetadata.checkout_url === 'string' && isAllowedCheckoutUrl(storedMetadata.checkout_url)) {
      return respond({
        checkout_url: storedMetadata.checkout_url,
        status: transaction.status,
      })
    }
  }

  let availableMethodsResponse: Response
  try {
    availableMethodsResponse = await fetch('https://api.mercadopago.com/v1/payment_methods', {
      headers: { Authorization: `Bearer ${accessToken}` },
    })
  } catch (error) {
    console.error('Falha ao consultar os meios de pagamento do Mercado Pago:', error)
    return respond({ error: 'Não foi possível consultar os meios de pagamento. Tente novamente.' }, 502)
  }
  if (!availableMethodsResponse.ok) {
    console.error('Mercado Pago recusou a consulta de meios de pagamento:', availableMethodsResponse.status)
    return respond({ error: 'O Mercado Pago não disponibilizou os meios de pagamento para esta conta.' }, 502)
  }

  const availableMethods = await availableMethodsResponse.json()
  const methods = Array.isArray(availableMethods) ? availableMethods : []
  const isSelectedMethod = (method: Record<string, unknown>) => paymentMethod === 'pix'
    ? method.id === 'pix' && method.payment_type_id === 'bank_transfer'
    : method.payment_type_id === 'credit_card'
  if (!methods.some((method: Record<string, unknown>) => isSelectedMethod(method))) {
    return respond({ error: `A forma ${paymentMethod === 'pix' ? 'Pix' : 'cartão de crédito'} não está habilitada nesta conta Mercado Pago.` }, 409)
  }
  const selectedPaymentType = paymentMethod === 'pix' ? 'bank_transfer' : 'credit_card'
  const excludedPaymentTypes = [...new Set(
    methods
      .map((method: Record<string, unknown>) => method.payment_type_id)
      .filter((type: unknown): type is string => (
        typeof type === 'string'
        && type !== selectedPaymentType
        && type !== 'account_money'
      )),
  )].map((id) => ({ id }))

  const webhookUrl = `${supabaseUrl.replace(/\/+$/, '')}/functions/v1/mercado-pago-webhook`
  const backUrl = new URL(
    `${new URL(siteUrl).pathname.replace(/\/+$/, '')}/minha-area/meus-imoveis`,
    siteOrigin,
  )
  backUrl.searchParams.set('pagamento', 'retorno')
  backUrl.searchParams.set('transacao', transaction.id)
  const preferenceBody = {
    items: [{
      id: transaction.id,
      title: transaction.transaction_type === 'individual_reactivation'
        ? `Renovação do anúncio: ${listing.title}`
        : `Publicação do anúncio: ${listing.title}`,
      quantity: 1,
      unit_price: transaction.amount_cents / 100,
      currency_id: 'BRL',
    }],
    payer: mode === 'production' && userData.user.email
      ? { email: userData.user.email }
      : undefined,
    external_reference: transaction.id,
    metadata: { billing_transaction_id: transaction.id, listing_id: listing.id },
    notification_url: webhookUrl,
    back_urls: {
      success: backUrl.toString(),
      pending: backUrl.toString(),
      failure: backUrl.toString(),
    },
    auto_return: 'approved',
    payment_methods: {
      ...(paymentMethod === 'pix' ? { default_payment_method_id: 'pix' } : {}),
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
        'X-Idempotency-Key': `${transaction.id}:${paymentMethod}:${checkoutConfigurationVersion}`,
      },
      body: JSON.stringify(preferenceBody),
    })
  } catch (error) {
    console.error('Falha ao criar preferência de pagamento:', error)
    return respond({ error: 'Não foi possível iniciar o checkout. Tente novamente.' }, 502)
  }
  const preference = await preferenceResponse.json().catch(() => null)
  if (!preferenceResponse.ok) {
    console.error(
      'Mercado Pago recusou a preferência de pagamento:',
      preferenceResponse.status,
      preference?.message || '',
      Array.isArray(preference?.cause)
        ? preference.cause.map((cause: Record<string, unknown>) => ({
          code: cause.code,
          description: cause.description,
        }))
        : [],
    )
    return respond({ error: 'O Mercado Pago não conseguiu iniciar o pagamento. Tente novamente.' }, 502)
  }

  const checkoutUrl = mode === 'test'
    ? preference.sandbox_init_point || preference.init_point
    : preference.init_point
  if (typeof preference.id !== 'string' || typeof checkoutUrl !== 'string' || !isAllowedCheckoutUrl(checkoutUrl)) {
    console.error('Mercado Pago retornou uma preferência sem URL segura de checkout.')
    return respond({ error: 'O Mercado Pago retornou uma resposta de checkout inválida.' }, 502)
  }

  const { error: recordError } = await serviceClient.rpc('record_individual_listing_checkout', {
    target_listing_id: listingId,
    selected_payment_method: paymentMethod,
    external_preference_id: preference.id,
    checkout_url: checkoutUrl,
  })
  if (recordError) {
    console.error('Falha ao registrar a preferência de pagamento:', recordError)
    return respond({ error: 'O checkout foi criado, mas não foi possível registrar o estado da cobrança. Tente novamente.' }, 500)
  }

  return respond({ checkout_url: checkoutUrl, status: 'aguardando_confirmacao' })
})
