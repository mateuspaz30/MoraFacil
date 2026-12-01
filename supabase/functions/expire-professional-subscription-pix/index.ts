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

  const now = new Date().toISOString()
  const { data: transactions, error: transactionsError } = await serviceClient
    .from('billing_transactions')
    .select('id, amount_cents, metadata')
    .eq('transaction_type', 'subscription')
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
        const { data: markedExpired, error } = await serviceClient.rpc('mark_professional_subscription_pix_expired', {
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
