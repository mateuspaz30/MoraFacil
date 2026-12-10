import { createClient } from 'npm:@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

const jsonResponse = (body: Record<string, unknown>, status = 200) => new Response(
  JSON.stringify(body),
  { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
)

const getMetadata = (value: unknown) => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
)

const isAllowedMercadoPagoMode = (mode: string | undefined, accessToken: string | undefined) => (
  (mode === 'test' && accessToken?.startsWith('TEST-'))
  || (mode === 'production' && accessToken?.startsWith('APP_USR-'))
)

const activePaymentStatuses = new Set(['pending', 'in_process', 'authorized', 'in_mediation'])
const terminalPaymentStatuses = new Set(['cancelled', 'canceled', 'rejected', 'refunded', 'charged_back'])

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (request.method !== 'POST') return jsonResponse({ error: 'Método não permitido.' }, 405)

  const authorization = request.headers.get('Authorization')
  const supabaseUrl = Deno.env.get('SUPABASE_URL')
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!authorization || !supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: 'A função administrativa não está configurada.' }, 500)
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  })
  const { data: userData, error: authError } = await callerClient.auth.getUser()
  if (authError || !userData.user) return jsonResponse({ error: 'Sessão inválida. Entre novamente.' }, 401)

  const { data: isAdmin, error: permissionError } = await callerClient.rpc('is_admin')
  if (permissionError) return jsonResponse({ error: `Não foi possível verificar a permissão: ${permissionError.message}` }, 500)
  if (!isAdmin) return jsonResponse({ error: 'Acesso restrito a administradores.' }, 403)

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  let body: { action?: string; targetUserId?: string; planId?: string; billingPeriod?: string }
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: 'Corpo da solicitação inválido.' }, 400)
  }

  if (body.action === 'list-users') {
    const authUsers = []
    const perPage = 500
    for (let page = 1; ; page += 1) {
      const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage })
      if (error) return jsonResponse({ error: `Não foi possível listar usuários: ${error.message}` }, 500)
      authUsers.push(...data.users)
      if (data.users.length < perPage) break
    }

    const userIds = authUsers.map((user) => user.id)
    const profiles = []
    for (let offset = 0; offset < userIds.length; offset += 500) {
      const { data, error } = await adminClient
        .from('user_profiles')
        .select('user_id, tipo_usuario, nome_completo, nome_imobiliaria')
        .in('user_id', userIds.slice(offset, offset + 500))
      if (error) return jsonResponse({ error: `Não foi possível carregar perfis: ${error.message}` }, 500)
      profiles.push(...(data || []))
    }

    const { data: adminRows, error: adminsError } = await adminClient.from('admin_users').select('user_id')
    if (adminsError) return jsonResponse({ error: `Não foi possível carregar as permissões: ${adminsError.message}` }, 500)

    const profilesByUserId = new Map(profiles.map((profile) => [profile.user_id, profile]))
    const adminIds = new Set((adminRows || []).map((row) => row.user_id))
    const users = authUsers.map((user) => {
      const profile = profilesByUserId.get(user.id)
      const userType = profile?.tipo_usuario || user.user_metadata?.tipo_usuario || ''
      return {
        id: user.id,
        email: user.email || '',
        name: userType === 'imobiliaria'
          ? profile?.nome_imobiliaria || user.user_metadata?.nome_imobiliaria || user.user_metadata?.full_name || ''
          : profile?.nome_completo || user.user_metadata?.full_name || '',
        userType,
        createdAt: user.created_at,
        isAdmin: adminIds.has(user.id),
      }
    }).sort((first, second) => String(second.createdAt).localeCompare(String(first.createdAt)))

    return jsonResponse({ users })
  }

  if (body.action === 'assign-professional-plan') {
    if (!body.targetUserId || !body.planId
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.targetUserId)
      || body.planId.length > 200
      || !['monthly', 'quarterly', 'annual'].includes(body.billingPeriod || '')) {
      return jsonResponse({ error: 'Usuário, plano ou periodicidade inválidos.' }, 400)
    }

    const [{ data: targetProfile, error: profileError }, { data: selectedPlan, error: planError }] = await Promise.all([
      adminClient.from('user_profiles').select('tipo_usuario').eq('user_id', body.targetUserId).maybeSingle(),
      adminClient.from('billing_plans')
        .select('id, account_type, active')
        .eq('id', body.planId)
        .maybeSingle(),
    ])
    if (profileError || planError) {
      console.error('Falha ao validar a conta e o plano profissional:', profileError || planError)
      return jsonResponse({ error: 'Não foi possível validar a conta e o plano selecionado.' }, 500)
    }
    if (!targetProfile || !selectedPlan?.active || selectedPlan.account_type !== targetProfile.tipo_usuario) {
      return jsonResponse({ error: 'O plano selecionado não corresponde ao tipo de conta profissional.' }, 400)
    }

    const { data: pendingTransactions, error: transactionsError } = await adminClient
      .from('billing_transactions')
      .select('id, user_id, plan_id, transaction_type, amount_cents, currency, status, payment_method, provider, provider_payment_id, metadata')
      .eq('user_id', body.targetUserId)
      .eq('transaction_type', 'subscription')
      .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
    if (transactionsError) {
      console.error('Falha ao carregar cobranças pendentes da assinatura:', transactionsError)
      return jsonResponse({ error: 'Não foi possível verificar as cobranças pendentes da assinatura.' }, 500)
    }

    const accessToken = Deno.env.get('MERCADO_PAGO_ACCESS_TOKEN')?.trim()
    const mode = Deno.env.get('MERCADO_PAGO_MODE')
    const expectedCollectorId = Deno.env.get('MERCADO_PAGO_COLLECTOR_ID')?.trim() || ''
    const providerConfigured = isAllowedMercadoPagoMode(mode, accessToken)
    const confirmApprovedPayment = async (
      transaction: Record<string, unknown>,
      payment: Record<string, unknown>,
    ) => {
      const selectedPaymentMethod = payment.payment_method_id === 'pix'
        ? 'pix'
        : payment.payment_type_id === 'credit_card' ? 'credit_card' : 'other'
      const { error } = await adminClient.rpc('confirm_listing_billing_transaction', {
        target_transaction_id: transaction.id,
        external_payment_id: String(payment.id),
        selected_payment_method: selectedPaymentMethod,
      })
      if (error) throw new Error(`O pagamento já foi aprovado, mas não foi possível atualizar a assinatura: ${error.message}`)
      throw new Error('Uma cobrança desta assinatura já foi aprovada. O plano não foi alterado pelo administrador; confira o pagamento antes de tentar novamente.')
    }

    const closeLegacyPreference = async (
      transaction: Record<string, unknown>,
      metadata: Record<string, unknown>,
    ) => {
      const preferenceId = typeof metadata.provider_preference_id === 'string'
        ? metadata.provider_preference_id
        : ''
      if (!preferenceId) return
      if (!providerConfigured || !accessToken) {
        throw new Error('Configure as credenciais do Mercado Pago para encerrar esta tentativa com segurança.')
      }

      const preferenceUrl = `https://api.mercadopago.com/checkout/preferences/${encodeURIComponent(preferenceId)}`
      let response = await fetch(preferenceUrl, { headers: { Authorization: `Bearer ${accessToken}` } })
      if (!response.ok) throw new Error('Não foi possível consultar o checkout anterior do Mercado Pago.')
      let preference = await response.json() as Record<string, unknown>
      const matchesTransaction = (value: Record<string, unknown>) => {
        const items = Array.isArray(value.items) ? value.items as Record<string, unknown>[] : []
        return String(value.id) === preferenceId
          && value.external_reference === transaction.id
          && (!expectedCollectorId || String(value.collector_id) === expectedCollectorId)
          && items.some((item) => item.id === transaction.id
            && item.currency_id === 'BRL'
            && item.quantity === 1
            && Math.round(Number(item.unit_price) * 100) === transaction.amount_cents)
      }
      if (!matchesTransaction(preference)) {
        throw new Error('O checkout anterior não corresponde à cobrança desta assinatura.')
      }
      const expiresAt = Date.parse(String(preference.expiration_date_to || ''))
      if (preference.expires !== true || !Number.isFinite(expiresAt) || expiresAt > Date.now()) {
        const now = Date.now()
        response = await fetch(preferenceUrl, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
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
      if (!matchesTransaction(preference)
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
        || metadata.pix_attempt_key
        || metadata.card_payment_id
        || metadata.card_payment_attempt_key
        || metadata.card_payment_status,
      )
      if (hasExternalAttempt && (!providerConfigured || !accessToken)) {
        throw new Error('Configure as credenciais do Mercado Pago para encerrar esta tentativa com segurança.')
      }
      if (preferenceId) await closeLegacyPreference(transaction, metadata)

      let approvedPayment: Record<string, unknown> | null = null
      if (hasExternalAttempt) {
        const searchUrl = new URL('https://api.mercadopago.com/v1/payments/search')
        searchUrl.searchParams.set('external_reference', String(transaction.id))
        searchUrl.searchParams.set('limit', '100')
        searchUrl.searchParams.set('sort', 'date_created')
        searchUrl.searchParams.set('criteria', 'desc')
        const searchResponse = await fetch(searchUrl, { headers: { Authorization: `Bearer ${accessToken}` } })
        if (!searchResponse.ok) throw new Error('Não foi possível conferir os pagamentos desta tentativa no Mercado Pago.')
        const payload = await searchResponse.json() as { results?: unknown; paging?: { total?: unknown } }
        const payments = Array.isArray(payload.results) ? payload.results as Record<string, unknown>[] : null
        const total = Number(payload.paging?.total)
        if (!payments || !Number.isSafeInteger(total) || total !== payments.length) {
          throw new Error('A consulta dos pagamentos está incompleta; nenhuma cobrança foi alterada.')
        }

        for (const payment of payments) {
          const actualPaymentMethod = payment.payment_method_id === 'pix'
            ? 'pix'
            : payment.payment_type_id === 'credit_card' ? 'credit_card' : 'other'
          const expectedPaymentMethod = transaction.payment_method || metadata.requested_payment_method
          if (!/^\d+$/.test(String(payment.id))
            || payment.external_reference !== transaction.id
            || payment.currency_id !== 'BRL'
            || Math.round(Number(payment.transaction_amount) * 100) !== transaction.amount_cents
            || payment.live_mode !== (mode === 'production')
            || (expectedCollectorId && String(payment.collector_id) !== expectedCollectorId)
            || (preferenceId && String(payment.preference_id) !== preferenceId)
            || (expectedPaymentMethod && expectedPaymentMethod !== actualPaymentMethod)) {
            throw new Error('Foi encontrada uma cobrança incompatível com esta assinatura; nenhuma alteração foi feita.')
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
          const cancellationResponse = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
              'X-Idempotency-Key': `admin-subscription-cancel:${transaction.id}:${paymentId}`,
            },
            body: JSON.stringify({ status: 'cancelled' }),
          })
          if (!cancellationResponse.ok) throw new Error('O Mercado Pago não encerrou o pagamento pendente. Tente novamente.')
          const cancelledPayment = await cancellationResponse.json() as Record<string, unknown>
          if (cancelledPayment.status === 'approved') {
            if (approvedPayment && String(approvedPayment.id) !== String(cancelledPayment.id)) {
              throw new Error('Há mais de um pagamento aprovado nesta cobrança; é necessária conferência manual.')
            }
            approvedPayment = cancelledPayment
            continue
          }
          if (!terminalPaymentStatuses.has(String(cancelledPayment.status))) {
            throw new Error('O pagamento continua ativo no Mercado Pago; a alteração do plano foi interrompida.')
          }

          const verifyResponse = await fetch(`https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`, {
            headers: { Authorization: `Bearer ${accessToken}` },
          })
          if (!verifyResponse.ok) throw new Error('Não foi possível confirmar o cancelamento no Mercado Pago.')
          const verifiedPayment = await verifyResponse.json() as Record<string, unknown>
          if (verifiedPayment.external_reference !== transaction.id
            || verifiedPayment.currency_id !== 'BRL'
            || Math.round(Number(verifiedPayment.transaction_amount) * 100) !== transaction.amount_cents
            || (expectedCollectorId && String(verifiedPayment.collector_id) !== expectedCollectorId)
            || (preferenceId && String(verifiedPayment.preference_id) !== preferenceId)) {
            throw new Error('A confirmação do cancelamento retornou dados incompatíveis.')
          }
          if (verifiedPayment.status === 'approved') approvedPayment = verifiedPayment
          else if (!terminalPaymentStatuses.has(String(verifiedPayment.status))) {
            throw new Error('O pagamento continua ativo no Mercado Pago; a alteração do plano foi interrompida.')
          }
        }
      }

      if (approvedPayment) await confirmApprovedPayment(transaction, approvedPayment)

      const { data: cancelledRows, error: cancellationError } = await adminClient
        .from('billing_transactions')
        .update({ status: 'cancelado', updated_at: new Date().toISOString() })
        .eq('id', transaction.id)
        .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
        .select('id')
      if (cancellationError) throw new Error(`Não foi possível encerrar a cobrança local: ${cancellationError.message}`)
      if (!cancelledRows?.length) throw new Error('A cobrança mudou durante o cancelamento. Atualize e tente novamente.')
    }

    try {
      for (const transaction of pendingTransactions || []) {
        await reconcilePendingTransaction(transaction)
      }

      const { data: stillPendingTransactions, error: pendingError } = await adminClient
        .from('billing_transactions')
        .select('id')
        .eq('user_id', body.targetUserId)
        .eq('transaction_type', 'subscription')
        .in('status', ['pendente_pagamento', 'aguardando_confirmacao'])
      if (pendingError) throw pendingError
      const reconciledIds = new Set((pendingTransactions || []).map((transaction) => transaction.id))
      if ((stillPendingTransactions || []).some((transaction) => !reconciledIds.has(transaction.id))) {
        throw new Error('Uma nova cobrança foi iniciada durante a alteração. Atualize e tente novamente.')
      }

      const { data: subscription, error: assignmentError } = await callerClient.rpc('assign_professional_plan', {
        target_user_id: body.targetUserId,
        target_plan_id: body.planId,
        activate_without_charge: true,
        target_billing_period: body.billingPeriod,
      })
      if (assignmentError) throw assignmentError
      return jsonResponse({ subscription })
    } catch (error) {
      console.error('Falha ao cancelar cobrança ou atribuir plano administrativo:', {
        targetUserId: body.targetUserId,
        error: error instanceof Error ? error.message : 'erro desconhecido',
      })
      return jsonResponse({
        error: error instanceof Error ? error.message : 'Não foi possível atribuir o plano.',
      }, 409)
    }
  }

  if (!['promote-admin', 'remove-admin'].includes(body.action || '') || !body.targetUserId) {
    return jsonResponse({ error: 'Ação ou usuário inválido.' }, 400)
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.targetUserId)) {
    return jsonResponse({ error: 'Identificador de usuário inválido.' }, 400)
  }

  const { data: targetData, error: targetError } = await adminClient.auth.admin.getUserById(body.targetUserId)
  if (targetError || !targetData.user) return jsonResponse({ error: 'Usuário não encontrado.' }, 404)

  if (body.action === 'promote-admin') {
    const { error } = await adminClient.from('admin_users').upsert({ user_id: body.targetUserId }, { onConflict: 'user_id' })
    if (error) return jsonResponse({ error: `Não foi possível conceder acesso administrativo: ${error.message}` }, 500)
    return jsonResponse({ success: true })
  }

  if (body.targetUserId === userData.user.id) {
    return jsonResponse({ error: 'Não é possível remover sua própria permissão administrativa.' }, 400)
  }

  const { count, error: countError } = await adminClient
    .from('admin_users')
    .select('user_id', { count: 'exact', head: true })
  if (countError) return jsonResponse({ error: `Não foi possível validar administradores: ${countError.message}` }, 500)
  if ((count || 0) <= 1) return jsonResponse({ error: 'O último administrador não pode ser removido.' }, 409)

  const { error } = await adminClient.from('admin_users').delete().eq('user_id', body.targetUserId)
  if (error) return jsonResponse({ error: `Não foi possível remover a permissão administrativa: ${error.message}` }, 500)
  return jsonResponse({ success: true })
})
