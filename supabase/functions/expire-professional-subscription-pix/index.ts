import { createClient } from 'npm:@supabase/supabase-js@2'

const isValidPaymentForTransaction = (
  payment: Record<string, unknown>,
  transaction: {
    id: string
    amount_cents: number
    paymentId: string
  },
  mode: string,
  expectedCollectorId: string,
) => (
  String(payment.id) === transaction.paymentId
  && payment.external_reference === transaction.id
  && payment.payment_method_id === 'pix'
  && payment.currency_id === 'BRL'
  && Math.round(Number(payment.transaction_amount) * 100) === transaction.amount_cents
  && payment.live_mode === (mode === 'production')
  && (!expectedCollectorId || String(payment.collector_id) === expectedCollectorId)
)

const getLegacyCheckoutPaymentMismatch = (
  payment: Record<string, unknown>,
  transaction: { id: string; amount_cents: number },
  mode: string,
  expectedCollectorId: string,
) => {
  if (!/^\d+$/.test(String(payment.id))) return 'invalid_payment_id'
  if (payment.external_reference !== transaction.id) return 'external_reference_mismatch'
  if (payment.currency_id !== 'BRL') return 'currency_mismatch'
  if (Math.round(Number(payment.transaction_amount) * 100) !== transaction.amount_cents) return 'amount_mismatch'
  if (payment.live_mode !== (mode === 'production')) return 'mode_mismatch'
  if (expectedCollectorId && String(payment.collector_id) !== expectedCollectorId) return 'collector_mismatch'
  return null
}

const matchesLegacyPreference = (
  preference: Record<string, unknown>,
  preferenceId: string,
  transaction: { id: string; amount_cents: number; transaction_type: string },
  expectedCollectorId: string,
) => {
  const metadata = preference.metadata && typeof preference.metadata === 'object'
    ? preference.metadata as Record<string, unknown>
    : {}
  const items = Array.isArray(preference.items) ? preference.items : []
  return String(preference.id) === preferenceId
    && preference.external_reference === transaction.id
    && (transaction.transaction_type !== 'subscription'
      ? metadata.billing_transaction_id === undefined
        || metadata.billing_transaction_id === null
        || metadata.billing_transaction_id === transaction.id
      : metadata.billing_transaction_id === transaction.id)
    && (!expectedCollectorId || String(preference.collector_id) === expectedCollectorId)
    && items.some((item: Record<string, unknown>) => (
      item.id === transaction.id
      && item.currency_id === 'BRL'
      && item.quantity === 1
      && Math.round(Number(item.unit_price) * 100) === transaction.amount_cents
    ))
}

const isExpiredPreference = (preference: Record<string, unknown>) => {
  const expirationDate = Date.parse(String(preference.expiration_date_to || ''))
  return preference.expires === true
    && Number.isFinite(expirationDate)
    && expirationDate <= Date.now()
}

Deno.serve(async (request) => {
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const accessToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN')
  const mode = Deno.env.get('MERCADO_PAGO_MODE')
  if (!supabaseUrl || !serviceRoleKey || !accessToken || !['test', 'production'].includes(mode || '')) {
    console.error('Configuração incompleta para expirar Pix de assinatura.')
    return Response.json({ error: 'Worker não configurado.' }, { status: 503 })
  }

  const serviceClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: authorized, error: authorizationError } = await serviceClient.rpc(
    'verify_professional_subscription_pix_expirer_secret',
    { target_secret: request.headers.get('x-cron-secret') || '' },
  )
  if (authorizationError) {
    console.error('Falha ao validar a chamada agendada de expiração Pix:', authorizationError)
    return Response.json({ error: 'Não foi possível validar a chamada.' }, { status: 500 })
  }
  if (authorized !== true) return Response.json({ error: 'Não autorizado.' }, { status: 401 })

  const requestBody = await request.json().catch(() => ({})) as Record<string, unknown>
  if (requestBody.action === 'reconcile_legacy_checkout') {
    const transactionId = typeof requestBody.target_transaction_id === 'string'
      ? requestBody.target_transaction_id
      : ''
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(transactionId)) {
      return Response.json({ error: 'Identificador de transação inválido.' }, { status: 400 })
    }

    const { data: transaction, error: transactionError } = await serviceClient
      .from('billing_transactions')
      .select('id, transaction_type, listing_id, plan_id, amount_cents, status, payment_method, created_at, metadata')
      .eq('id', transactionId)
      .maybeSingle()
    if (transactionError || !transaction
      || !['subscription', 'individual_listing', 'individual_reactivation'].includes(transaction.transaction_type)) {
      console.error('Falha ao carregar o checkout legado:', transactionError)
      return Response.json({ error: 'Não foi possível localizar o checkout antigo.' }, { status: 404 })
    }

    const metadata = transaction.metadata && typeof transaction.metadata === 'object'
      ? transaction.metadata as Record<string, unknown>
      : {}
    const preferenceId = typeof metadata.provider_preference_id === 'string'
      ? metadata.provider_preference_id
      : ''
    const isPaid = transaction.status === 'pago'
    if ((!isPaid && transaction.status !== 'aguardando_confirmacao')
      || (!isPaid && (transaction.transaction_type === 'subscription'
        ? transaction.payment_method !== null
        : !['pix', 'credit_card'].includes(String(transaction.payment_method))))
      || !/^[a-z0-9-]{1,128}$/i.test(preferenceId)
      || Date.parse(transaction.created_at) > Date.now() - 5 * 60 * 1000) {
      return Response.json({ status: 'not_eligible' }, { status: 409 })
    }

    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim() || ''
    const inspectPayments = async () => {
      const searchUrl = new URL('https://api.mercadopago.com/v1/payments/search')
      searchUrl.searchParams.set('external_reference', transaction.id)
      searchUrl.searchParams.set('limit', '100')
      searchUrl.searchParams.set('sort', 'date_created')
      searchUrl.searchParams.set('criteria', 'desc')
      const response = await fetch(searchUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!response.ok) return { status: 'provider_error' as const }

      const payload = await response.json()
      const payments = Array.isArray(payload?.results) ? payload.results : null
      const total = Number(payload?.paging?.total)
      if (!payments || !Number.isSafeInteger(total) || total !== payments.length) {
        return { status: 'incomplete_results' as const }
      }

      let approvedPayment: Record<string, unknown> | null = null
      let activePayment = false
      for (const payment of payments) {
        const mismatch = getLegacyCheckoutPaymentMismatch(
          payment,
          transaction,
          mode || '',
          expectedCollectorId,
        )
        if (mismatch) return { status: 'mismatched_payment' as const, reason: mismatch }
        if (payment.status === 'approved') {
          if (approvedPayment) return { status: 'multiple_approved_payments' as const }
          approvedPayment = payment
        } else if (['pending', 'in_process', 'authorized', 'in_mediation'].includes(String(payment.status))) {
          activePayment = true
        } else if (!['cancelled', 'canceled', 'rejected'].includes(String(payment.status))) {
          return { status: 'unknown_payment_status' as const }
        }
      }

      return approvedPayment
        ? { status: 'approved' as const, payment: approvedPayment }
        : activePayment
          ? { status: 'active_payment' as const }
          : { status: 'no_active_payment' as const }
    }

    const closeLegacyPreference = async () => {
      let preferenceResponse = await fetch(
        `https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(preferenceId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      )
      if (!preferenceResponse.ok) {
        console.error('Falha ao consultar a preferência antiga no Mercado Pago.', {
          transactionId: transaction.id,
          status: preferenceResponse.status,
        })
        return { status: 'preference_lookup_failed' as const }
      }

      let preference = await preferenceResponse.json()
      if (!matchesLegacyPreference(preference, preferenceId, transaction, expectedCollectorId)) {
        return { status: 'preference_mismatch' as const }
      }
      if (!isExpiredPreference(preference)) {
        const now = Date.now()
        const updateResponse = await fetch(
          `https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(preferenceId)}`,
          {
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
          },
        )
        if (!updateResponse.ok) {
          console.error('Mercado Pago não aceitou a expiração da preferência antiga.', {
            transactionId: transaction.id,
            status: updateResponse.status,
          })
          return { status: 'preference_expiration_failed' as const }
        }
        preferenceResponse = await fetch(
          `https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(preferenceId)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        )
        if (!preferenceResponse.ok) {
          console.error('Não foi possível confirmar a expiração da preferência antiga.', {
            transactionId: transaction.id,
            status: preferenceResponse.status,
          })
          return { status: 'preference_expiration_unverified' as const }
        }
        preference = await preferenceResponse.json()
      }

      return matchesLegacyPreference(preference, preferenceId, transaction, expectedCollectorId)
        && isExpiredPreference(preference)
        ? { status: 'preference_expired' as const }
        : { status: 'preference_still_active' as const }
    }
    const clearPaidPreferenceMetadata = async () => {
      const { data: cleared, error } = await serviceClient.rpc(
        'clear_expired_legacy_paid_checkout_preference',
        {
          target_transaction_id: transaction.id,
          target_preference_id: preferenceId,
        },
      )
      if (error) {
        console.error('Falha ao remover a referência do checkout antigo já pago:', error)
        return 'error' as const
      }
      return cleared === true ? 'cleared' as const : 'already_cleared' as const
    }

    try {
      if (isPaid) {
        const preferenceResult = await closeLegacyPreference()
        if (preferenceResult.status !== 'preference_expired') {
          return Response.json({ status: preferenceResult.status }, { status: 409 })
        }
        if (await clearPaidPreferenceMetadata() === 'error') {
          return Response.json({ status: 'paid_preference_metadata_not_cleared' }, { status: 500 })
        }
        return Response.json({ status: 'paid_preference_expired' })
      }

      const initialPaymentCheck = await inspectPayments()
      if (initialPaymentCheck.status === 'mismatched_payment') {
        return Response.json({ status: initialPaymentCheck.status, reason: initialPaymentCheck.reason }, { status: 409 })
      }
      if (initialPaymentCheck.status === 'approved') {
        const payment = initialPaymentCheck.payment
        const selectedPaymentMethod = payment.payment_method_id === 'pix'
          ? 'pix'
          : payment.payment_type_id === 'credit_card'
            ? 'credit_card'
            : payment.payment_type_id
              ? 'other'
              : ''
        if (!selectedPaymentMethod) {
          return Response.json({ status: 'review_required' }, { status: 409 })
        }
        const { error } = await serviceClient.rpc('confirm_listing_billing_transaction', {
          target_transaction_id: transaction.id,
          external_payment_id: String(payment.id),
          selected_payment_method: selectedPaymentMethod,
        })
        if (error) {
          console.error('Falha ao confirmar o pagamento encontrado no checkout legado:', error)
          return Response.json({ error: 'O pagamento foi encontrado, mas não foi possível confirmar a cobrança.' }, { status: 500 })
        }
        const preferenceResult = await closeLegacyPreference()
        if (preferenceResult.status !== 'preference_expired') {
          return Response.json({
            status: 'paid',
            preference_status: preferenceResult.status,
          }, { status: 502 })
        }
        if (await clearPaidPreferenceMetadata() === 'error') {
          return Response.json({ status: 'paid_preference_metadata_not_cleared' }, { status: 500 })
        }
        return Response.json({ status: 'paid' })
      }
      if (initialPaymentCheck.status !== 'no_active_payment') {
        return Response.json({ status: initialPaymentCheck.status }, { status: 409 })
      }

      const preferenceResult = await closeLegacyPreference()
      if (preferenceResult.status !== 'preference_expired') {
        return Response.json({ status: preferenceResult.status }, { status: 409 })
      }

      await new Promise((resolve) => setTimeout(resolve, 5000))
      const finalPaymentCheck = await inspectPayments()
      if (finalPaymentCheck.status === 'mismatched_payment') {
        return Response.json({ status: finalPaymentCheck.status, reason: finalPaymentCheck.reason }, { status: 409 })
      }
      if (finalPaymentCheck.status === 'approved') {
        const payment = finalPaymentCheck.payment
        const selectedPaymentMethod = payment.payment_method_id === 'pix'
          ? 'pix'
          : payment.payment_type_id === 'credit_card'
            ? 'credit_card'
            : payment.payment_type_id
              ? 'other'
              : ''
        if (!selectedPaymentMethod) {
          return Response.json({ status: 'review_required' }, { status: 409 })
        }
        const { error } = await serviceClient.rpc('confirm_listing_billing_transaction', {
          target_transaction_id: transaction.id,
          external_payment_id: String(payment.id),
          selected_payment_method: selectedPaymentMethod,
        })
        if (error) {
          console.error('Falha ao confirmar o pagamento detectado após expirar o checkout:', error)
          return Response.json({ error: 'O pagamento foi encontrado, mas não foi possível confirmar a assinatura.' }, { status: 500 })
        }
        if (await clearPaidPreferenceMetadata() === 'error') {
          return Response.json({ status: 'paid_preference_metadata_not_cleared' }, { status: 500 })
        }
        return Response.json({ status: 'paid' })
      }
      if (finalPaymentCheck.status !== 'no_active_payment') {
        return Response.json({ status: finalPaymentCheck.status }, { status: 409 })
      }

      const releaseFunction = transaction.transaction_type === 'subscription'
        ? 'release_expired_legacy_professional_subscription_checkout'
        : 'release_expired_legacy_individual_listing_checkout'
      const { data: released, error: releaseError } = await serviceClient.rpc(releaseFunction, {
          target_transaction_id: transaction.id,
          target_preference_id: preferenceId,
        })
      if (releaseError) {
        console.error('Falha ao liberar a cobrança do checkout legado expirado:', releaseError)
        return Response.json({ error: 'A preferência expirou, mas a cobrança não pôde ser liberada.' }, { status: 500 })
      }
      return Response.json({ status: released ? 'released' : 'state_changed' })
    } catch (error) {
      console.error('Falha inesperada ao reconciliar o checkout antigo:', {
        transactionId: transaction.id,
        error: error instanceof Error ? error.message : 'erro desconhecido',
      })
      return Response.json({ status: 'reconciliation_failed' }, { status: 502 })
    }
  }

  const now = new Date().toISOString()
  const { data: transactions, error: transactionsError } = await serviceClient
    .from('billing_transactions')
    .select('id, transaction_type, listing_id, amount_cents, metadata')
    .in('transaction_type', ['subscription', 'individual_listing', 'individual_reactivation', 'featured_listing'])
    .eq('status', 'aguardando_confirmacao')
    .eq('payment_method', 'pix')
    .lte('metadata->>pix_expires_at', now)
    .not('metadata->>pix_payment_id', 'is', null)
    .order('updated_at', { ascending: true })
    .limit(25)
  if (transactionsError) {
    console.error('Falha ao localizar Pix de assinatura expirados:', transactionsError)
    return Response.json({ error: 'Não foi possível carregar os pagamentos expirados.' }, { status: 500 })
  }

  let expired = 0
  let confirmed = 0
  let failed = 0
  const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim() || ''

  for (const transaction of transactions || []) {
    const metadata = transaction.metadata && typeof transaction.metadata === 'object'
      ? transaction.metadata as Record<string, unknown>
      : {}
    const paymentId = typeof metadata.pix_payment_id === 'string' ? metadata.pix_payment_id : ''
    if (!/^\d+$/.test(paymentId) || !Number.isSafeInteger(transaction.amount_cents)) {
      console.error('Pix expirado com metadados inválidos; mantido para revisão.', { transactionId: transaction.id })
      failed += 1
      continue
    }
    const pixExpiresAt = Date.parse(String(metadata.pix_expires_at || ''))
    const currentAttemptStartedAt = Date.parse(String(metadata.pix_attempt_started_at || ''))
    if (Number.isFinite(currentAttemptStartedAt)
      && Number.isFinite(pixExpiresAt)
      && currentAttemptStartedAt > pixExpiresAt) {
      continue
    }

    try {
      let paymentResponse = await fetch(
        `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
      )
      if (!paymentResponse.ok) {
        console.error('Falha ao consultar Pix expirado no Mercado Pago.', {
          transactionId: transaction.id,
          status: paymentResponse.status,
        })
        failed += 1
        continue
      }

      let payment = await paymentResponse.json()
      const expectedPayment = { id: transaction.id, amount_cents: transaction.amount_cents, paymentId }
      if (!isValidPaymentForTransaction(payment, expectedPayment, mode || '', expectedCollectorId)) {
        console.error('Pix expirado não corresponde à cobrança; mantido para revisão.', {
          transactionId: transaction.id,
        })
        failed += 1
        continue
      }

      if (payment.status === 'pending' || payment.status === 'in_process') {
        const cancellationResponse = await fetch(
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
        if (!cancellationResponse.ok) {
          console.warn('Mercado Pago não aceitou o cancelamento automático do Pix expirado.', {
            transactionId: transaction.id,
            status: cancellationResponse.status,
          })
        }
        paymentResponse = await fetch(
          `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
          { headers: { Authorization: `Bearer ${accessToken}` } },
        )
        if (!paymentResponse.ok) {
          console.error('Não foi possível confirmar o resultado do cancelamento do Pix.', {
            transactionId: transaction.id,
            status: paymentResponse.status,
          })
          failed += 1
          continue
        }
        payment = await paymentResponse.json()
        if (!isValidPaymentForTransaction(payment, expectedPayment, mode || '', expectedCollectorId)) {
          console.error('A consulta após cancelamento retornou um Pix incompatível.', {
            transactionId: transaction.id,
          })
          failed += 1
          continue
        }
      }

      if (payment.status === 'approved') {
        const { error } = await serviceClient.rpc('confirm_listing_billing_transaction', {
          target_transaction_id: transaction.id,
          external_payment_id: paymentId,
          selected_payment_method: 'pix',
        })
        if (error) {
          console.error('Falha ao confirmar Pix pago durante a expiração:', error)
          failed += 1
          continue
        }
        confirmed += 1
        continue
      }

      if (['cancelled', 'canceled', 'rejected'].includes(String(payment.status))) {
        if (transaction.transaction_type === 'featured_listing') {
          const { error } = await serviceClient.rpc('release_featured_listing_pix_attempt', {
            target_transaction_id: transaction.id,
            target_listing_id: transaction.listing_id,
            external_payment_id: paymentId,
            external_payment_status: payment.status,
          })
          if (error) {
            console.error('Falha ao registrar o cancelamento do Pix de destaque expirado:', error)
            failed += 1
            continue
          }
          expired += 1
          continue
        }

        const expirationFunction = transaction.transaction_type === 'subscription'
          ? 'mark_professional_subscription_pix_expired'
          : 'mark_individual_listing_pix_expired'
        const { data: markedExpired, error } = await serviceClient.rpc(expirationFunction, {
          target_transaction_id: transaction.id,
          target_payment_id: paymentId,
          target_payment_status: payment.status,
        })
        if (error) {
          console.error('Falha ao registrar o cancelamento do Pix expirado:', error)
          failed += 1
          continue
        }
        if (markedExpired) expired += 1
        continue
      }

      console.warn('Pix expirado continua em estado não terminal no Mercado Pago.', {
        transactionId: transaction.id,
        paymentStatus: payment.status ?? null,
      })
    } catch (error) {
      console.error('Falha inesperada ao expirar Pix de assinatura:', {
        transactionId: transaction.id,
        error: error instanceof Error ? error.message : 'erro desconhecido',
      })
      failed += 1
    }
  }

  return Response.json({ processed: (transactions || []).length, expired, confirmed, failed })
})
