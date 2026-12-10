export const BILLING_STATUS_LABELS = {
  isento: 'Sem cobrança',
  pendente_pagamento: 'Pendente de pagamento',
  aguardando_confirmacao: 'Aguardando confirmação',
  pago: 'Pago',
  cortesia_admin: 'Liberado pelo administrador',
}

const unwrap = ({ data, error }) => {
  if (error) throw error
  return data
}

export async function loadAdminBillingData(client) {
  const [plansResult, subscriptionsResult] = await Promise.all([
    client.from('billing_plans').select('*').order('account_type').order('active_listing_limit'),
    client.from('user_subscriptions').select('*'),
  ])
  return {
    plans: unwrap(plansResult) || [],
    subscriptions: unwrap(subscriptionsResult) || [],
  }
}

export async function loadProfessionalBillingData(client, userId, accountType) {
  const [subscriptionResult, plansResult] = await Promise.all([
    client.from('user_subscriptions').select('*').eq('user_id', userId).maybeSingle(),
    client.from('billing_plans').select('*').eq('account_type', accountType).order('monthly_price_cents'),
  ])
  return {
    subscription: unwrap(subscriptionResult),
    plans: unwrap(plansResult) || [],
  }
}

export async function assignProfessionalPlan(client, userId, planId, activateWithoutCharge = true) {
  return unwrap(await client.rpc('assign_professional_plan', {
    target_user_id: userId,
    target_plan_id: planId,
    activate_without_charge: activateWithoutCharge,
  }))
}

export async function suspendProfessionalPlan(client, userId) {
  return unwrap(await client.rpc('suspend_professional_subscription', {
    target_user_id: userId,
  }))
}

export async function updateProfessionalPlan(client, plan) {
  return unwrap(await client.rpc('update_professional_billing_plan_configuration', {
    target_plan_id: plan.id,
    target_name: plan.name,
    target_plan_kind: plan.plan_kind,
    target_active_listing_limit: plan.active_listing_limit,
    target_featured_listing_limit: plan.featured_listing_limit,
    target_validity_days: plan.validity_days,
    target_monthly_price_cents: plan.monthly_price_cents,
    target_suggested_monthly_price_cents: plan.suggested_monthly_price_cents,
    target_verified_badge: plan.verified_badge,
    target_active: plan.active,
  }))
}

export async function startProfessionalSubscriptionCheckout(client, planId, paymentMethod, attemptKey, options = {}) {
  const { action, cardPayment, billingPeriod = 'monthly', transactionId } = options
  const { data, error } = await client.functions.invoke('professional-subscription-checkout', {
    body: {
      planId,
      billingPeriod,
      ...(transactionId ? { transactionId } : {}),
      ...(paymentMethod ? { paymentMethod } : {}),
      ...(attemptKey ? { attemptKey } : {}),
      ...(action ? { action } : {}),
      ...(cardPayment ? { cardPayment } : {}),
    },
  })
  if (error) {
    const response = error.context
    if (response instanceof Response) {
      const body = await response.clone().json().catch(() => null)
      if (body?.error) throw new Error(body.error)
    }
    throw error
  }
  return data
}

export async function expireProfessionalSubscriptionPix(client, transactionId, planId, billingPeriod) {
  return startProfessionalSubscriptionCheckout(client, planId, undefined, undefined, {
    action: 'expire_pix',
    billingPeriod,
    transactionId,
  })
}

export async function replaceProfessionalSubscriptionPix(client, transactionId, planId, billingPeriod) {
  return startProfessionalSubscriptionCheckout(client, planId, undefined, undefined, {
    action: 'replace_pix',
    billingPeriod,
    transactionId,
  })
}

export async function requestIndividualListingReactivation(client, listingId) {
  return unwrap(await client.rpc('request_individual_listing_reactivation', {
    target_listing_id: listingId,
  }))
}

export async function startIndividualListingCheckout(client, listingId, paymentMethod, attemptKey, options = {}) {
  const { data, error } = await client.functions.invoke('individual-listing-checkout', {
    body: {
      listingId,
      paymentMethod,
      ...(attemptKey ? { attemptKey } : {}),
      ...(options.action ? { action: options.action } : {}),
      ...(options.cardPayment ? { cardPayment: options.cardPayment } : {}),
    },
  })
  if (error) {
    const response = error.context
    if (response instanceof Response) {
      const body = await response.clone().json().catch(() => null)
      if (body?.error) throw new Error(body.error)
    }
    throw error
  }
  return data
}

export async function startFeaturedListingCheckout(client, listingId, paymentMethod, attemptKey, options = {}) {
  const { action, cardPayment } = options
  const { data, error } = await client.functions.invoke('featured-listing-checkout', {
    body: {
      listingId,
      paymentMethod,
      ...(attemptKey ? { attemptKey } : {}),
      ...(action ? { action } : {}),
      ...(cardPayment ? { cardPayment } : {}),
    },
  })
  if (error) {
    const response = error.context
    if (response instanceof Response) {
      const body = await response.clone().json().catch(() => null)
      if (body?.error) throw new Error(body.error)
    }
    throw error
  }
  return data
}

export async function manageFeaturedListingAsAdmin(client, listingId, management) {
  const { action: managementAction, ...options } = management
  const { data, error } = await client.functions.invoke('admin-featured-listing-management', {
    body: {
      action: 'admin_manage',
      listingId,
      managementAction,
      ...options,
    },
  })
  if (error) {
    const response = error.context
    if (response instanceof Response) {
      const body = await response.clone().json().catch(() => null)
      if (body?.error) throw new Error(body.error)
    }
    throw error
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || data.status !== 'updated'
    || !data.listing || typeof data.listing !== 'object' || Array.isArray(data.listing)) {
    throw new Error('O servidor retornou dados inválidos para a gestão do destaque.')
  }
  return data
}

export async function reconcileIndividualListingPayment(client, paymentId, listingId) {
  const { data, error } = await client.functions.invoke('admin-reconcile-individual-payment', {
    body: { paymentId, listingId: String(listingId) },
  })
  if (error) {
    const response = error.context
    if (response instanceof Response) {
      const body = await response.clone().json().catch(() => null)
      if (body?.error) throw new Error(body.error)
    }
    throw error
  }
  return data
}

export async function releaseListingWithoutCharge(client, listingId) {
  return unwrap(await client.rpc('admin_release_listing_without_charge', {
    target_listing_id: listingId,
  }))
}
