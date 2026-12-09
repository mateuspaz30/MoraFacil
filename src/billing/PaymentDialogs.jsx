import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Clock3, Copy, CreditCard, QrCode, Shield } from 'lucide-react'
import { hasValidCnpj, hasValidCpf, onlyDigits } from './paymentValidation.js'

let mercadoPagoSdkPromise
const loadMercadoPagoSdk = () => {
  if (window.MercadoPago) return Promise.resolve(window.MercadoPago)
  if (mercadoPagoSdkPromise) return mercadoPagoSdkPromise

  mercadoPagoSdkPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = 'https://sdk.mercadopago.com/js/v2'
    script.async = true
    script.onload = () => {
      if (window.MercadoPago) resolve(window.MercadoPago)
      else reject(new Error('Não foi possível iniciar o formulário seguro do Mercado Pago.'))
    }
    script.onerror = () => {
      mercadoPagoSdkPromise = null
      reject(new Error('Não foi possível carregar o formulário seguro do Mercado Pago.'))
    }
    document.head.appendChild(script)
  })
  return mercadoPagoSdkPromise
}

const formatIdentificationNumber = (value, documentType) => {
  const digits = onlyDigits(value).slice(0, documentType === 'CNPJ' ? 14 : 11)
  if (documentType === 'CNPJ') {
    if (digits.length <= 2) return digits
    if (digits.length <= 5) return `${digits.slice(0, 2)}.${digits.slice(2)}`
    if (digits.length <= 8) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5)}`
    if (digits.length <= 12) return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8)}`
    return `${digits.slice(0, 2)}.${digits.slice(2, 5)}.${digits.slice(5, 8)}/${digits.slice(8, 12)}-${digits.slice(12)}`
  }
  if (digits.length <= 3) return digits
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`
}

function MercadoPagoCreditCardForm({ publicKey, amountCents, idPrefix, cardholderName, cpf, documentType = 'CPF', documentNumber = cpf, allowDocumentTypeChange = false, onDocumentTypeChange, showSecurityNote = true, email, busy, ready, retryPending, onSubmit, onReady, onSdkError }) {
  const callbacksRef = useRef({ onSubmit, onReady, onSdkError })
  const [documentNumberValue, setDocumentNumberValue] = useState(() => {
    const digits = onlyDigits(documentNumber || '')
    return digits.length === (documentType === 'CNPJ' ? 14 : 11)
      ? formatIdentificationNumber(digits, documentType)
      : ''
  })
  const formId = `${idPrefix}-credit-card-form`
  const fieldId = useCallback((name) => `${idPrefix}-${name}`, [idPrefix])

  useEffect(() => {
    callbacksRef.current = { onSubmit, onReady, onSdkError }
  }, [onSubmit, onReady, onSdkError])

  useEffect(() => {
    let active = true
    let cardForm = null
    loadMercadoPagoSdk()
      .then(async (MercadoPago) => {
        if (!active) return
        const sdk = new MercadoPago(publicKey, { locale: 'pt-BR' })
        const identificationTypes = await sdk.getIdentificationTypes()
        const availableIdentificationTypes = Array.isArray(identificationTypes)
          ? identificationTypes.filter((item) => (
            allowDocumentTypeChange
              ? ['CPF', 'CNPJ'].includes(item.id)
              : item.id === documentType
          ))
          : []
        if (!availableIdentificationTypes.some((item) => item.id === documentType)) {
          callbacksRef.current.onSdkError(`O Mercado Pago não disponibilizou o tipo de documento ${documentType} para esta conta.`)
          return
        }
        const identificationTypeSelect = document.getElementById(fieldId('card-identification-type'))
        if (!identificationTypeSelect) {
          callbacksRef.current.onSdkError('Não foi possível preparar o campo de documento do cartão.')
          return
        }
        identificationTypeSelect.replaceChildren(...availableIdentificationTypes.map((item) => new Option(item.name, item.id)))
        identificationTypeSelect.value = documentType
        cardForm = sdk.cardForm({
          amount: (amountCents / 100).toFixed(2),
          iframe: true,
          form: {
            id: formId,
            cardholderName: { id: fieldId('cardholder-name') },
            cardholderEmail: { id: fieldId('cardholder-email') },
            cardNumber: { id: fieldId('card-number'), placeholder: '0000 0000 0000 0000' },
            expirationDate: { id: fieldId('card-expiration'), placeholder: 'MM/AA' },
            securityCode: { id: fieldId('card-security-code'), placeholder: 'CVV' },
            installments: { id: fieldId('card-installments') },
            identificationType: { id: fieldId('card-identification-type') },
            identificationNumber: { id: fieldId('card-identification-number') },
            issuer: { id: fieldId('card-issuer') },
          },
          callbacks: {
            onFormMounted(error) {
              if (!active) return
              if (error) callbacksRef.current.onSdkError('Não foi possível preparar os campos seguros do cartão.')
              else callbacksRef.current.onReady()
            },
            onSubmit(event) {
              event.preventDefault()
              try {
                const cardData = cardForm?.getCardFormData()
                const nameInput = document.getElementById(fieldId('cardholder-name'))
                callbacksRef.current.onSubmit({
                  ...cardData,
                  cardholderName: nameInput?.value || '',
                })
              } catch {
                callbacksRef.current.onSdkError('Não foi possível tokenizar o cartão. Confira os campos e tente novamente.')
              }
            },
            onError() {
              if (active) callbacksRef.current.onSdkError('Confira os dados do cartão e tente novamente.')
            },
          },
        })
      })
      .catch((error) => {
        if (active) callbacksRef.current.onSdkError(error?.message || 'Não foi possível carregar o formulário seguro do Mercado Pago.')
      })

    return () => {
      active = false
      cardForm?.unmount()
    }
  }, [allowDocumentTypeChange, amountCents, documentType, fieldId, formId, idPrefix, publicKey])

  return (
    <form
      id={formId}
      className={`listing-card-form${busy ? ' is-processing' : ''}`}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="listing-card-fields">
        <label className="listing-card-field">
          <span>Número do cartão</span>
          <div id={fieldId('card-number')} className="listing-card-secure-field" data-checkout="cardNumber" aria-label="Número do cartão" />
        </label>
        <div className="listing-card-field-row">
          <label className="listing-card-field">
            <span>Data de vencimento (mm/aa)</span>
            <div id={fieldId('card-expiration')} className="listing-card-secure-field" data-checkout="expirationDate" aria-label="Data de vencimento, mês e ano" />
          </label>
          <label className="listing-card-field">
            <span>Código de segurança</span>
            <div id={fieldId('card-security-code')} className="listing-card-secure-field" data-checkout="securityCode" aria-label="Código de segurança" />
          </label>
        </div>
        <label className="listing-card-field">
          <span>Nome do titular como aparece no cartão</span>
          <input
            id={fieldId('cardholder-name')}
            name="cardholderName"
            data-checkout="cardholderName"
            type="text"
            autoComplete="cc-name"
            maxLength="120"
            defaultValue={cardholderName}
            required
          />
        </label>
        <div className="listing-card-field-row">
          <label className="listing-card-field">
            <span>Tipo de documento</span>
            <select
              id={fieldId('card-identification-type')}
              name="identificationType"
              data-checkout="identificationType"
              value={documentType}
              onChange={(event) => {
                if (event.target.value === documentType) return
                setDocumentNumberValue('')
                onDocumentTypeChange?.(event.target.value)
              }}
              required
            />
          </label>
          <label className="listing-card-field">
            <span>Documento do titular ({documentType})</span>
            <input
              id={fieldId('card-identification-number')}
              name="identificationNumber"
              data-checkout="identificationNumber"
              type="text"
              inputMode="numeric"
              autoComplete="off"
              maxLength={documentType === 'CNPJ' ? 18 : 14}
              placeholder={documentType === 'CNPJ' ? '00.000.000/0000-00' : '000.000.000-00'}
              value={documentNumberValue}
              onChange={(event) => setDocumentNumberValue(formatIdentificationNumber(event.target.value, documentType))}
              required
            />
          </label>
        </div>
        <div className="listing-card-field-row">
          <label className="listing-card-field">
            <span>Banco emissor</span>
            <select id={fieldId('card-issuer')} name="issuer" data-checkout="issuer" defaultValue="" required>
              <option value="">Selecione o emissor</option>
            </select>
          </label>
          <label className="listing-card-field">
            <span>Parcelas</span>
            <select id={fieldId('card-installments')} name="installments" data-checkout="installments" defaultValue="" required>
              <option value="">Selecione as parcelas</option>
            </select>
          </label>
        </div>
      </div>
      <input id={fieldId('cardholder-email')} name="cardholderEmail" data-checkout="cardholderEmail" type="hidden" defaultValue={email} />
      {showSecurityNote && <p className="listing-card-security-note"><Shield size={15} aria-hidden="true" /> Os dados do cartão são tokenizados pelo Mercado Pago e não são armazenados pelo Mora Fácil.</p>}
      <button className="listing-card-submit" type="submit" disabled={!ready || busy || retryPending}>
        {busy ? 'Processando pagamento…' : retryPending ? 'Confira a tentativa abaixo' : 'Pagar'}
      </button>
    </form>
  )
}

export function IndividualListingPaymentDialog({
  listing,
  onClose,
  onStartPayment,
  onLoadCardConfig,
  onCheckPayment,
  onPaymentApproved,
  cardholderName,
  cpf,
  documentType = 'CPF',
  documentNumber = cpf,
  email,
  amountCents = 490,
  checkoutTitle,
  paymentKind = 'listing',
}) {
  const [paymentStartingMethod, setPaymentStartingMethod] = useState('')
  const [paymentError, setPaymentError] = useState('')
  const [pixPayment, setPixPayment] = useState(null)
  const [pixAttemptKey, setPixAttemptKey] = useState(() => crypto.randomUUID())
  const [pixSecondsRemaining, setPixSecondsRemaining] = useState(0)
  const [pixCopied, setPixCopied] = useState(false)
  const [cardConfig, setCardConfig] = useState(null)
  const [cardPayment, setCardPayment] = useState(null)
  const [cardFormReady, setCardFormReady] = useState(false)
  const [cardRetry, setCardRetry] = useState(null)
  const [cardRetryNeedsAction, setCardRetryNeedsAction] = useState(false)
  const [checkingPayment, setCheckingPayment] = useState(false)
  const [legacyCheckout, setLegacyCheckout] = useState(null)
  const cardSubmittingRef = useRef(false)
  const billingStatus = listing.billing_status
  const isFeaturedPurchase = paymentKind === 'featured'
  const idPrefix = isFeaturedPurchase ? 'featured-listing' : 'listing'
  const paymentConfirmed = billingStatus === 'pago'
  const releasedWithoutPayment = ['isento', 'cortesia_admin'].includes(billingStatus)
  const awaitingConfirmation = billingStatus === 'aguardando_confirmacao'
  const released = paymentConfirmed || releasedWithoutPayment
  const activeStep = released ? 2 : awaitingConfirmation || paymentStartingMethod || pixPayment || cardPayment || legacyCheckout ? 1 : 0
  const pixExpired = Boolean(pixPayment && pixSecondsRemaining <= 0)
  const paymentBusy = Boolean(paymentStartingMethod || checkingPayment)
  const pixCountdown = `${String(Math.floor(pixSecondsRemaining / 60)).padStart(2, '0')}:${String(pixSecondsRemaining % 60).padStart(2, '0')}`
  const statusMessage = cardConfig && paymentError
    ? 'Revise os dados do cartão ou repita a tentativa segura para continuar.'
    : paymentConfirmed
    ? isFeaturedPurchase
      ? 'Pagamento confirmado. O destaque foi aplicado ao anúncio.'
      : 'Pagamento confirmado. O anúncio está liberado conforme o status atual do sistema.'
    : billingStatus === 'cortesia_admin'
      ? 'Este anúncio foi liberado pelo administrador sem cobrança.'
      : billingStatus === 'isento'
        ? 'Este anúncio está isento de cobrança.'
        : cardPayment
          ? 'Pagamento enviado ao Mercado Pago. Esta janela atualizará o anúncio assim que a aprovação for confirmada.'
          : pixPayment && pixExpired
          ? 'O prazo deste Pix terminou. Gere um novo código para continuar.'
          : pixPayment
            ? 'Aguardando o pagamento. Esta janela vai atualizar o anúncio automaticamente após a confirmação.'
            : awaitingConfirmation
                ? 'Checkout iniciado. O sistema aguarda a confirmação segura do Mercado Pago.'
                : legacyCheckout
                  ? 'Esta cobrança foi criada no checkout anterior e continua aguardando a confirmação do Mercado Pago.'
              : `A cobrança de ${new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(amountCents / 100)} está pendente. O anúncio permanece fora da vitrine até a confirmação.`

  useEffect(() => {
    if (!pixPayment?.expires_at) return undefined
    const updateCountdown = () => {
      const expiresAt = Date.parse(pixPayment.expires_at)
      const secondsRemaining = Number.isFinite(expiresAt)
        ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
        : 0
      setPixSecondsRemaining(secondsRemaining)
    }
    updateCountdown()
    const intervalId = window.setInterval(updateCountdown, 1000)
    return () => window.clearInterval(intervalId)
  }, [pixPayment])

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (event.key === 'Escape' && !paymentBusy) onClose()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose, paymentBusy])

  useEffect(() => {
    if (!pixPayment?.transaction_id) return undefined
    let active = true
    let checking = false
    const verifyPayment = async () => {
      if (checking) return
      checking = true
      try {
        const result = await onCheckPayment(pixPayment.transaction_id)
        if (active && result?.status === 'pago') {
          await onPaymentApproved(listing, result.listing)
        }
      } catch (error) {
        console.error('Falha ao consultar o pagamento Pix:', error)
        if (active) setPaymentError('Não foi possível consultar a confirmação agora. O modal continuará tentando.')
      } finally {
        checking = false
      }
    }
    verifyPayment()
    const intervalId = window.setInterval(verifyPayment, 3000)
    return () => {
      active = false
      window.clearInterval(intervalId)
    }
  }, [listing, onCheckPayment, onPaymentApproved, pixPayment])

  useEffect(() => {
    if (!legacyCheckout?.transaction_id) return undefined
    let active = true
    let checking = false
    const verifyPayment = async () => {
      if (checking) return
      checking = true
      try {
        const result = await onCheckPayment(legacyCheckout.transaction_id)
        if (active && result?.status === 'pago') {
          await onPaymentApproved(listing, result.listing)
          setLegacyCheckout(null)
        }
      } catch (error) {
        console.error('Falha ao consultar o pagamento legado do destaque:', error)
        if (active) setPaymentError('Não foi possível consultar a confirmação agora. O modal continuará tentando.')
      } finally {
        checking = false
      }
    }
    verifyPayment()
    const intervalId = window.setInterval(verifyPayment, 3000)
    return () => {
      active = false
      window.clearInterval(intervalId)
    }
  }, [legacyCheckout, listing, onCheckPayment, onPaymentApproved])

  useEffect(() => {
    if (!cardPayment?.transaction_id) return undefined
    let active = true
    let checking = false
    const verifyPayment = async () => {
      if (checking) return
      checking = true
      try {
        const result = await onCheckPayment(cardPayment.transaction_id)
        if (active && result?.status === 'pago') {
          await onPaymentApproved(listing, result.listing, 'credit_card')
        }
      } catch (error) {
        console.error('Falha ao consultar a confirmação do cartão:', error)
        if (active) setPaymentError('Não foi possível consultar a confirmação agora. O modal continuará tentando.')
      } finally {
        checking = false
      }
    }
    verifyPayment()
    const intervalId = window.setInterval(verifyPayment, 3000)
    return () => {
      active = false
      window.clearInterval(intervalId)
    }
  }, [cardPayment, listing, onCheckPayment, onPaymentApproved])

  const requestPixPayment = async (newAttempt = false) => {
    const attemptKey = newAttempt ? crypto.randomUUID() : pixAttemptKey
    if (newAttempt) setPixAttemptKey(attemptKey)
    setPaymentStartingMethod('pix')
    setPaymentError('')
    setPixCopied(false)
    try {
      const result = await onStartPayment(listing, 'pix', attemptKey)
      if (result?.checkout_url && result.transaction_id) {
        setLegacyCheckout({ ...result, status: 'legacy_pending' })
        return
      }
      if (result?.status === 'paid') {
        await onPaymentApproved(listing, result.transaction_id)
        return
      }
      if (!result?.qr_code || !result?.qr_code_base64 || !result?.expires_at || !result?.transaction_id) {
        throw new Error('O Mercado Pago não retornou os dados necessários para exibir o Pix.')
      }
      const expiration = Date.parse(result.expires_at)
      setPixSecondsRemaining(Number.isFinite(expiration)
        ? Math.max(0, Math.ceil((expiration - Date.now()) / 1000))
        : 0)
      setPixPayment(result)
    } catch (error) {
      setPaymentError(error.message)
    } finally {
      setPaymentStartingMethod('')
    }
  }

  const requestCardConfiguration = async () => {
    setPaymentStartingMethod('credit_card')
    setPaymentError('')
    try {
      const result = await onLoadCardConfig(listing)
      if (result?.checkout_url && result.transaction_id) {
        setLegacyCheckout({ ...result, status: 'legacy_pending' })
        return
      }
      if (result?.status === 'pending' && result.transaction_id) {
        setCardConfig({ pending: true })
        setCardPayment(result)
        return
      }
      if (!result?.public_key) throw new Error('O servidor não retornou a chave pública do Mercado Pago.')
      setCardConfig(result)
      setCardFormReady(false)
      setCardRetry(null)
      setCardRetryNeedsAction(false)
    } catch (error) {
      setPaymentError(error.message)
    } finally {
      setPaymentStartingMethod('')
    }
  }

  const submitCardAttempt = async (attempt) => {
    if (cardSubmittingRef.current) return
    cardSubmittingRef.current = true
    setPaymentStartingMethod('credit_card')
    setPaymentError('')
    setCardRetryNeedsAction(false)
    try {
      const result = await onStartPayment(listing, 'credit_card', attempt.attemptKey, attempt.cardPayment)
      if (result?.status === 'paid') {
        setCardRetry(null)
        await onPaymentApproved(listing, result.transaction_id, 'credit_card')
        return
      }
      if (result?.status === 'rejected') {
        setCardRetry(null)
        setCardConfig((current) => current ? { ...current, attempt_key: crypto.randomUUID() } : current)
        setPaymentError(result.message || 'O pagamento não foi aprovado. Confira os dados ou tente outro cartão.')
        return
      }
      if (result?.status === 'pending' && result.transaction_id) {
        setCardRetry(null)
        setCardPayment(result)
        return
      }
      throw new Error('O Mercado Pago não retornou o status desta tentativa de pagamento.')
    } catch (error) {
      setPaymentError(error.message)
      setCardRetry(attempt)
      setCardRetryNeedsAction(true)
    } finally {
      cardSubmittingRef.current = false
      setPaymentStartingMethod('')
    }
  }

  const handleCardFormSubmit = (cardData) => {
    if (cardRetryNeedsAction) {
      setPaymentError('Tente novamente a solicitação pendente antes de iniciar uma nova tentativa.')
      return
    }
    const payerDocument = onlyDigits(cardData.identificationNumber || '')
    const validDocument = cardData.identificationType === 'CNPJ'
      ? hasValidCnpj(payerDocument)
      : cardData.identificationType === 'CPF' && hasValidCpf(payerDocument)
    if (!validDocument) {
      setPaymentError('Informe um CPF ou CNPJ válido para o titular do cartão.')
      return
    }
    if (!['CPF', 'CNPJ'].includes(cardData.identificationType)
      || !cardData.token
      || !cardData.paymentMethodId
      || !cardData.issuerId
      || !cardData.installments
      || !cardData.cardholderName.trim()) {
      setPaymentError('Confira todos os dados do cartão, do titular e as parcelas.')
      return
    }
    const attempt = {
      attemptKey: cardConfig.attempt_key || crypto.randomUUID(),
      cardPayment: {
        token: cardData.token,
        paymentMethodId: cardData.paymentMethodId,
        issuerId: String(cardData.issuerId),
        installments: Number(cardData.installments),
        identificationType: cardData.identificationType,
        identificationNumber: payerDocument,
        cardholderName: cardData.cardholderName.trim(),
      },
    }
    setCardRetry(attempt)
    void submitCardAttempt(attempt)
  }

  const copyPixCode = async () => {
    try {
      await navigator.clipboard.writeText(pixPayment.qr_code)
      setPixCopied(true)
      setPaymentError('')
    } catch (error) {
      console.error('Falha ao copiar o código Pix:', error)
      setPaymentError('Não foi possível copiar automaticamente. Selecione e copie o código Pix.')
    }
  }

  const verifyPaymentNow = async () => {
    const transactionId = pixPayment?.transaction_id || cardPayment?.transaction_id || legacyCheckout?.transaction_id
    if (!transactionId || checkingPayment) return
    setCheckingPayment(true)
    setPaymentError('')
    try {
      const result = await onCheckPayment(transactionId)
      if (result?.status === 'pago') await onPaymentApproved(listing, result.listing)
      else setPaymentError('O pagamento ainda não foi confirmado. Aguarde alguns instantes e tente novamente.')
    } catch (error) {
      console.error('Falha ao verificar o pagamento do destaque:', error)
      setPaymentError(error.message || 'Não foi possível verificar o pagamento agora.')
    } finally {
      setCheckingPayment(false)
    }
  }

  return (
    <div className="property-modal-backdrop listing-payment-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && !paymentBusy && onClose()}>
      <section className="listing-payment-dialog" role="dialog" aria-modal="true" aria-labelledby="listing-payment-title">
        <header className="listing-payment-heading">
          <div>
            <span className="listing-payment-eyebrow">{isFeaturedPurchase ? 'Destaque pago' : 'Pagamento do anúncio'}</span>
            <h2 id="listing-payment-title">{checkoutTitle || (cardConfig ? 'Pague com cartão de crédito' : listing.title)}</h2>
            {(cardConfig || isFeaturedPurchase) && <p className="listing-card-listing-title">{listing.title}</p>}
          </div>
          <button type="button" className="listing-payment-close" aria-label="Fechar pagamento" disabled={paymentBusy} onClick={onClose}>×</button>
        </header>

        <div className={`listing-payment-status${released ? ' is-released' : ''}`} role="status">
          <strong>{released
            ? isFeaturedPurchase ? 'Destaque confirmado' : 'Anúncio liberado'
            : pixPayment ? pixExpired ? 'Pix expirado' : 'Aguardando o pagamento...'
              : awaitingConfirmation || paymentStartingMethod ? 'Processando pagamento' : 'Aguardando pagamento'}</strong>
          <p>{statusMessage}</p>
          {isFeaturedPurchase && paymentConfirmed && (
            <p className="listing-featured-payment-result">
              {listing.destaque_home
                ? 'Seu anúncio está na vitrine. Os 7 dias de destaque já começaram.'
                : 'Seu anúncio entrou na fila automática. Os 7 dias começam quando houver uma vaga na vitrine.'}
            </p>
          )}
        </div>

        <ol className="listing-payment-progress" aria-label="Etapas do pagamento">
          {['Aguardando pagamento', 'Processando', 'Liberado'].map((step, index) => (
            <li key={step} className={index === activeStep ? 'is-current' : index < activeStep ? 'is-complete' : ''}>
              <span>{index < activeStep ? <Check size={14} aria-hidden="true" /> : index + 1}</span>
              {step}
            </li>
          ))}
        </ol>

        <div className={`listing-payment-amount${cardConfig ? ' is-card-checkout' : ''}`}>
          <span>{cardConfig ? 'Total a pagar' : 'Valor do pagamento'}</span>
          <strong>{releasedWithoutPayment ? 'R$ 0,00' : new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(amountCents / 100)}</strong>
        </div>

        {isFeaturedPurchase && !paymentConfirmed && (
          <p className="listing-payment-integration-note">
            Pague com Pix ou cartão. Os 7 dias de destaque começam assim que o anúncio entra na vitrine — se as 20 vagas estiverem ocupadas, ele vai para a fila automaticamente.
          </p>
        )}

        {pixPayment && !pixExpired && !released && (
          <div className="listing-pix-checkout">
            <div className="listing-pix-timer" role="timer" aria-label={`Pix expira em ${pixCountdown}`}>
              <Clock3 size={19} aria-hidden="true" />
              <span>Este Pix expira em</span>
              <strong>{pixCountdown}</strong>
            </div>
            <div className="listing-pix-qr-frame">
              <img src={`data:image/png;base64,${pixPayment.qr_code_base64}`} alt="QR Code Pix para pagamento do anúncio" />
            </div>
            <p className="listing-pix-instructions">Escaneie o QR Code no aplicativo do seu banco ou copie o código Pix abaixo.</p>
            <label className="listing-pix-code-label" htmlFor={`${idPrefix}-pix-copy-code`}>Pix Copia e Cola</label>
            <div className="listing-pix-code-row">
              <textarea id={`${idPrefix}-pix-copy-code`} value={pixPayment.qr_code} readOnly rows={3} onFocus={(event) => event.target.select()} />
              <button type="button" onClick={copyPixCode} aria-label="Copiar código Pix">
                {pixCopied ? <Check size={19} aria-hidden="true" /> : <Copy size={19} aria-hidden="true" />}
                {pixCopied ? 'Copiado' : 'Copiar'}
              </button>
            </div>
            <p className="listing-pix-waiting" role="status"><span aria-hidden="true" />Aguardando o pagamento...</p>
            <p className="listing-pix-instructions">Após pagar, confirmaremos automaticamente e atualizaremos seu anúncio. Não feche esta janela até aparecer a confirmação.</p>
            <button type="button" className="listing-card-back" disabled={checkingPayment} onClick={verifyPaymentNow}>
              {checkingPayment ? 'Verificando…' : 'Já paguei · verificar status'}
            </button>
          </div>
        )}

        {legacyCheckout && !released && (
          <div className="listing-pix-expired">
            <strong>Retome sua cobrança pendente</strong>
            <p>Continue pelo Mercado Pago para evitar gerar uma cobrança duplicada. A confirmação será acompanhada automaticamente e o anúncio atualizado assim que o pagamento for reconhecido.</p>
            <a className="listing-payment-legacy-link" href={legacyCheckout.checkout_url} target="_blank" rel="noopener noreferrer">
              Retomar pagamento no Mercado Pago
            </a>
            <button type="button" className="listing-card-back" disabled={checkingPayment} onClick={verifyPaymentNow}>
              {checkingPayment ? 'Verificando…' : 'Já paguei · verificar status'}
            </button>
          </div>
        )}

        {!released && !pixPayment && !cardConfig && !cardPayment && !legacyCheckout && (
          <>
            <h3 className="listing-payment-methods-title">Forma de pagamento</h3>
            <div className="listing-payment-methods">
              <button type="button" disabled={Boolean(paymentStartingMethod)} onClick={() => requestPixPayment()}>
                <QrCode size={22} aria-hidden="true" />
                <span><strong>{paymentStartingMethod === 'pix' ? 'Gerando QR Code…' : 'Pagar com Pix'}</strong><small>QR Code dentro do Mora Fácil</small></span>
              </button>
              <button type="button" disabled={Boolean(paymentStartingMethod)} onClick={requestCardConfiguration}>
                <CreditCard size={22} aria-hidden="true" />
                <span><strong>{paymentStartingMethod === 'credit_card' ? 'Preparando cartão…' : 'Pagar com cartão'}</strong><small>Formulário seguro no Mora Fácil</small></span>
              </button>
            </div>
            <p className="listing-payment-integration-note">
              A liberação só acontece após a confirmação segura do pagamento pelo servidor.
            </p>
          </>
        )}

        {cardConfig && !cardPayment && !released && !pixPayment && (
          <div className="listing-card-checkout">
            <MercadoPagoCreditCardForm
              publicKey={cardConfig.public_key}
              amountCents={amountCents}
              idPrefix={idPrefix}
              cardholderName={cardholderName}
              cpf={documentNumber}
              documentType={documentType}
              documentNumber={documentNumber}
              email={email}
              busy={paymentStartingMethod === 'credit_card'}
              ready={cardFormReady}
              retryPending={cardRetryNeedsAction}
              onSubmit={handleCardFormSubmit}
              onReady={() => setCardFormReady(true)}
              onSdkError={setPaymentError}
            />
            {cardRetryNeedsAction && (
              <div className="listing-card-retry">
                <p>A resposta da tentativa ainda não foi confirmada. Repita a mesma solicitação para evitar uma cobrança duplicada.</p>
                <button type="button" disabled={paymentStartingMethod === 'credit_card'} onClick={() => submitCardAttempt(cardRetry)}>
                  {paymentStartingMethod === 'credit_card' ? 'Verificando…' : 'Tentar novamente com segurança'}
                </button>
              </div>
            )}
            <button type="button" className="listing-card-back" disabled={paymentStartingMethod === 'credit_card'} onClick={() => {
              setCardConfig(null)
              setCardFormReady(false)
              setCardRetry(null)
              setCardRetryNeedsAction(false)
              setPaymentError('')
            }}>
              Voltar para as formas de pagamento
            </button>
          </div>
        )}

        {cardPayment && !released && (
          <div className="listing-card-pending" role="status">
            <span aria-hidden="true" />
            <strong>Processando pagamento pelo Mercado Pago</strong>
            <p>A aprovação pode levar alguns instantes. O anúncio será atualizado automaticamente após a confirmação.</p>
            <button type="button" className="listing-card-back" disabled={checkingPayment} onClick={verifyPaymentNow}>
              {checkingPayment ? 'Verificando…' : 'Já paguei · verificar status'}
            </button>
          </div>
        )}

        {pixPayment && pixExpired && !released && (
          <div className="listing-pix-expired">
            <strong>O tempo para pagar este Pix acabou.</strong>
            <p>O código expirado não pode ser usado. Gere um novo Pix para continuar.</p>
            <button type="button" disabled={Boolean(paymentStartingMethod)} onClick={() => requestPixPayment(true)}>
              <QrCode size={19} aria-hidden="true" />
              {paymentStartingMethod === 'pix' ? 'Gerando novo Pix…' : 'Gerar novo Pix'}
            </button>
          </div>
        )}

        {paymentError && <p className="listing-payment-error" role="alert">{paymentError}</p>}

        <div className="listing-payment-actions">
          <button type="button" disabled={paymentBusy} onClick={onClose}>{released ? 'Fechar' : 'Entendi'}</button>
        </div>
      </section>
    </div>
  )
}

export function FeaturedListingPaymentDialog(props) {
  return (
    <IndividualListingPaymentDialog
      {...props}
      amountCents={1990}
      checkoutTitle="Destacar este anúncio"
      paymentKind="featured"
    />
  )
}

export function ProfessionalSubscriptionPaymentDialog({
  plan,
  billingPeriod,
  onClose,
  onStartPayment,
  onPixExpired,
  onCheckPayment,
  onPaymentApproved,
  cardholderName,
  documentType,
  documentNumber,
  email,
}) {
  const [paymentStartingMethod, setPaymentStartingMethod] = useState('')
  const [selectedDocumentType, setSelectedDocumentType] = useState(documentType === 'CNPJ' ? 'CNPJ' : 'CPF')
  const [paymentError, setPaymentError] = useState('')
  const [pixPayment, setPixPayment] = useState(null)
  const [pixAttemptKey, setPixAttemptKey] = useState(() => crypto.randomUUID())
  const [pixSecondsRemaining, setPixSecondsRemaining] = useState(0)
  const [pixCopied, setPixCopied] = useState(false)
  const [cardConfig, setCardConfig] = useState(null)
  const [cardPayment, setCardPayment] = useState(null)
  const [cardFormReady, setCardFormReady] = useState(false)
  const [cardRetry, setCardRetry] = useState(null)
  const [cardRetryNeedsAction, setCardRetryNeedsAction] = useState(false)
  const [transactionId, setTransactionId] = useState('')
  const [paymentConfirmed, setPaymentConfirmed] = useState(false)
  const cardSubmittingRef = useRef(false)
  const pixExpiryHandledRef = useRef('')
  const period = ({
    monthly: { label: 'Mensal', days: 30, months: 1, priceCents: plan.monthly_price_cents },
    quarterly: { label: 'Trimestral', days: 90, months: 3, priceCents: plan.quarterly_price_cents },
    annual: { label: 'Anual', days: 365, months: 12, priceCents: plan.annual_price_cents },
  })[billingPeriod] || { label: 'Mensal', days: 30, months: 1, priceCents: plan.monthly_price_cents }
  const formatPrice = (priceCents) => Number.isSafeInteger(priceCents)
    ? new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(priceCents / 100)
    : 'Valor a definir'
  const pixExpired = Boolean(pixPayment && pixSecondsRemaining <= 0)

  useEffect(() => {
    if (!pixPayment?.expires_at) return undefined
    const updateCountdown = () => {
      const expiresAt = Date.parse(pixPayment.expires_at)
      setPixSecondsRemaining(Number.isFinite(expiresAt)
        ? Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))
        : 0)
    }
    updateCountdown()
    const intervalId = window.setInterval(updateCountdown, 1000)
    return () => window.clearInterval(intervalId)
  }, [pixPayment])

  useEffect(() => {
    if (!pixExpired || !transactionId || !onPixExpired) return undefined
    const expiryKey = `${transactionId}:${pixPayment?.expires_at || ''}`
    if (pixExpiryHandledRef.current === expiryKey) return undefined
    pixExpiryHandledRef.current = expiryKey
    let active = true
    onPixExpired(transactionId)
      .then(async (result) => {
        if (!active || result?.status !== 'paid') return
        await onPaymentApproved(plan, billingPeriod)
        if (active) setPaymentConfirmed(true)
      })
      .catch((error) => {
        console.error('Falha ao encerrar o Pix expirado da assinatura:', error)
        if (active) setPaymentError(`Não foi possível encerrar o Pix expirado. ${error.message}`)
      })
    return () => { active = false }
  }, [billingPeriod, onPaymentApproved, onPixExpired, pixExpired, pixPayment?.expires_at, plan, transactionId])

  useEffect(() => {
    if (!transactionId || paymentConfirmed) return undefined
    let active = true
    let checking = false
    let handled = false
    const verifyPayment = async () => {
      if (checking || handled) return
      checking = true
      try {
        const transaction = await onCheckPayment(transactionId)
        if (active && transaction?.status === 'pago') {
          await onPaymentApproved(plan, billingPeriod)
          if (active) {
            handled = true
            setPaymentConfirmed(true)
          }
        }
      } catch (error) {
        console.error('Falha ao consultar a confirmação da assinatura:', error)
        if (active) setPaymentError('Não foi possível consultar a confirmação agora. O modal continuará tentando.')
      } finally {
        checking = false
      }
    }
    void verifyPayment()
    const intervalId = window.setInterval(verifyPayment, 3000)
    return () => {
      active = false
      window.clearInterval(intervalId)
    }
  }, [billingPeriod, onCheckPayment, onPaymentApproved, paymentConfirmed, plan, transactionId])

  const startPixPayment = async (newAttempt = false) => {
    const attemptKey = newAttempt ? crypto.randomUUID() : pixAttemptKey
    if (newAttempt) {
      setPixAttemptKey(attemptKey)
      setPixPayment(null)
    }
    setPaymentStartingMethod('pix')
    setPaymentError('')
    setPixCopied(false)
    try {
      const result = await onStartPayment(plan, 'pix', attemptKey)
      if (result?.transaction_id) setTransactionId(result.transaction_id)
      if (result?.status === 'paid') {
        await onPaymentApproved(plan, billingPeriod)
        setPaymentConfirmed(true)
        return
      }
      if (!result?.qr_code || !result?.qr_code_base64 || !result?.expires_at || !result?.transaction_id) {
        throw new Error('O Mercado Pago não retornou os dados necessários para exibir o Pix.')
      }
      setPixPayment(result)
    } catch (error) {
      setPaymentError(error.message)
    } finally {
      setPaymentStartingMethod('')
    }
  }

  const requestCardConfiguration = async () => {
    setPaymentStartingMethod('credit_card')
    setPaymentError('')
    setSelectedDocumentType(documentType === 'CNPJ' ? 'CNPJ' : 'CPF')
    try {
      const result = await onStartPayment(plan, 'credit_card', undefined, undefined, 'card_config')
      if (result?.status === 'pending' && result.transaction_id) {
        setTransactionId(result.transaction_id)
        setCardPayment(result)
        return
      }
      if (!result?.public_key) throw new Error('O servidor não retornou a chave pública do Mercado Pago.')
      setCardConfig(result)
      setCardFormReady(false)
      setCardRetry(null)
      setCardRetryNeedsAction(false)
    } catch (error) {
      setPaymentError(error.message)
    } finally {
      setPaymentStartingMethod('')
    }
  }

  const submitCardAttempt = async (attempt) => {
    if (cardSubmittingRef.current) return
    cardSubmittingRef.current = true
    setPaymentStartingMethod('credit_card')
    setPaymentError('')
    setCardRetryNeedsAction(false)
    try {
      const result = await onStartPayment(plan, 'credit_card', attempt.attemptKey, attempt.cardPayment, 'card_payment')
      if (result?.transaction_id) setTransactionId(result.transaction_id)
      if (result?.status === 'paid') {
        setCardRetry(null)
        await onPaymentApproved(plan, billingPeriod)
        setPaymentConfirmed(true)
        return
      }
      if (result?.status === 'rejected') {
        setCardRetry(null)
        setPaymentError(result.message || 'O pagamento não foi aprovado. Confira os dados ou tente outro cartão.')
        return
      }
      if (result?.status === 'pending' && result.transaction_id) {
        setCardRetry(null)
        setCardPayment(result)
        return
      }
      throw new Error('O Mercado Pago não retornou o status desta tentativa de pagamento.')
    } catch (error) {
      setPaymentError(error.message)
      setCardRetry(attempt)
      setCardRetryNeedsAction(true)
    } finally {
      cardSubmittingRef.current = false
      setPaymentStartingMethod('')
    }
  }

  const handleCardFormSubmit = (cardData) => {
    if (cardRetryNeedsAction) {
      setPaymentError('Repita a tentativa pendente antes de iniciar uma nova solicitação.')
      return
    }
    const payerDocument = onlyDigits(cardData.identificationNumber || '')
    const validDocument = selectedDocumentType === 'CNPJ'
      ? hasValidCnpj(payerDocument)
      : hasValidCpf(payerDocument)
    if (!validDocument) {
      setPaymentError(`Informe um ${selectedDocumentType} válido para o titular do cartão.`)
      return
    }
    if (cardData.identificationType !== selectedDocumentType
      || !cardData.token
      || !cardData.paymentMethodId
      || !cardData.issuerId
      || !cardData.installments
      || !cardData.cardholderName.trim()) {
      setPaymentError('Confira os dados do cartão, do titular e as parcelas.')
      return
    }
    const attempt = {
      attemptKey: cardConfig.attempt_key || crypto.randomUUID(),
      cardPayment: {
        token: cardData.token,
        paymentMethodId: cardData.paymentMethodId,
        issuerId: String(cardData.issuerId),
        installments: Number(cardData.installments),
        identificationType: cardData.identificationType,
        identificationNumber: payerDocument,
        cardholderName: cardData.cardholderName.trim(),
      },
    }
    setCardRetry(attempt)
    void submitCardAttempt(attempt)
  }

  const copyPixCode = async () => {
    try {
      await navigator.clipboard.writeText(pixPayment.qr_code)
      setPixCopied(true)
      setPaymentError('')
    } catch (error) {
      console.error('Falha ao copiar o código Pix da assinatura:', error)
      setPaymentError('Não foi possível copiar automaticamente. Selecione e copie o código Pix.')
    }
  }

  const statusHeading = paymentConfirmed
    ? 'Pagamento confirmado'
    : pixExpired
      ? 'Pix expirado'
      : cardPayment || pixPayment
        ? 'Aguardando confirmação'
        : paymentStartingMethod
          ? 'Processando pagamento'
          : 'Pagamento seguro'

  return (
    <div className="property-modal-backdrop listing-payment-backdrop" role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="listing-payment-dialog" role="dialog" aria-modal="true" aria-labelledby="professional-payment-title">
        <header className="listing-payment-heading">
          <div>
            <span className="listing-payment-eyebrow">Assinatura profissional</span>
            <h2 id="professional-payment-title">{plan.name}</h2>
          </div>
          <button type="button" className="listing-payment-close" aria-label="Fechar pagamento" onClick={onClose}>×</button>
        </header>

        <div className={`listing-payment-status${paymentConfirmed ? ' is-released' : ''}`} role="status">
          <strong>{statusHeading}</strong>
          <p>{paymentConfirmed
            ? 'A assinatura e os limites do plano foram atualizados após a confirmação segura do pagamento.'
            : cardPayment
              ? 'O Mercado Pago está processando o cartão. A assinatura será atualizada assim que o pagamento for confirmado.'
              : pixPayment
                ? pixExpired
                  ? 'Este código Pix expirou. A cobrança será encerrada e você pode iniciar um novo checkout.'
                  : 'Pague o Pix abaixo. A confirmação será consultada automaticamente.'
                : 'Escolha uma forma de pagamento. Os dados do cartão são processados pelo Mercado Pago e não são armazenados pelo Mora Fácil.'}</p>
        </div>

        <div className={`listing-payment-amount professional-subscription-amount${cardConfig ? ' is-card-checkout' : ''}`}>
          <span>{cardConfig ? 'Total a pagar' : `Plano ${period.label.toLocaleLowerCase('pt-BR')} · ${period.days} dias`}</span>
          <strong>{formatPrice(period.priceCents)}</strong>
          {period.months > 1 && (
            <small className="listing-payment-period-equivalent">
              Equivale a {formatPrice(Math.round(period.priceCents / period.months))}/mês
            </small>
          )}
        </div>

        {paymentConfirmed ? (
          <div className="listing-payment-actions">
            <button type="button" onClick={onClose}>Fechar</button>
          </div>
        ) : pixPayment && !pixExpired ? (
          <div className="listing-pix-checkout">
            <div className="listing-pix-timer" role="timer" aria-label={`Pix expira em ${`${String(Math.floor(pixSecondsRemaining / 60)).padStart(2, '0')}:${String(pixSecondsRemaining % 60).padStart(2, '0')}`}`}>
              <Clock3 size={19} aria-hidden="true" />
              <span>Este Pix expira em</span>
              <strong>{`${String(Math.floor(pixSecondsRemaining / 60)).padStart(2, '0')}:${String(pixSecondsRemaining % 60).padStart(2, '0')}`}</strong>
            </div>
            <div className="listing-pix-qr-frame">
              <img src={`data:image/png;base64,${pixPayment.qr_code_base64}`} alt="QR Code Pix para pagamento da assinatura" />
            </div>
            <p className="listing-pix-instructions">Escaneie o QR Code no aplicativo do seu banco ou copie o código Pix abaixo.</p>
            <label className="listing-pix-code-label" htmlFor="subscription-pix-copy-code">Pix Copia e Cola</label>
            <div className="listing-pix-code-row">
              <textarea id="subscription-pix-copy-code" value={pixPayment.qr_code} readOnly rows={3} onFocus={(event) => event.target.select()} />
              <button type="button" onClick={copyPixCode} aria-label="Copiar código Pix">
                {pixCopied ? <Check size={19} aria-hidden="true" /> : <Copy size={19} aria-hidden="true" />}
                {pixCopied ? 'Copiado' : 'Copiar'}
              </button>
            </div>
            <p className="listing-pix-waiting" role="status"><span aria-hidden="true" />Aguardando a confirmação do pagamento...</p>
          </div>
        ) : pixPayment && pixExpired ? (
          <div className="listing-pix-expired">
            <strong>O tempo para pagar este Pix acabou.</strong>
            <p>Gere um novo código para continuar. O código expirado não será reutilizado.</p>
            <button type="button" disabled={Boolean(paymentStartingMethod)} onClick={() => startPixPayment(true)}>
              <QrCode size={19} aria-hidden="true" />
              {paymentStartingMethod === 'pix' ? 'Gerando novo Pix…' : 'Gerar novo Pix'}
            </button>
          </div>
        ) : cardPayment ? (
          <div className="listing-card-pending" role="status">
            <span aria-hidden="true" />
            <strong>Processando pagamento pelo Mercado Pago</strong>
            <p>A aprovação pode levar alguns instantes. A assinatura será atualizada automaticamente após a confirmação.</p>
          </div>
        ) : cardConfig ? (
          <div className="listing-card-checkout">
            <MercadoPagoCreditCardForm
              publicKey={cardConfig.public_key}
              amountCents={period.priceCents}
              idPrefix="subscription"
              cardholderName={cardholderName}
              documentType={selectedDocumentType}
              documentNumber={documentNumber}
              allowDocumentTypeChange
              showSecurityNote={false}
              onDocumentTypeChange={(value) => {
                setSelectedDocumentType(value)
                setCardFormReady(false)
                setPaymentError('')
              }}
              email={email}
              busy={paymentStartingMethod === 'credit_card'}
              ready={cardFormReady}
              retryPending={cardRetryNeedsAction}
              onSubmit={handleCardFormSubmit}
              onReady={() => setCardFormReady(true)}
              onSdkError={setPaymentError}
            />
            {cardRetryNeedsAction && (
              <div className="listing-card-retry">
                <p>A resposta da tentativa ainda não foi confirmada. Repita a mesma solicitação para evitar uma cobrança duplicada.</p>
                <button type="button" disabled={paymentStartingMethod === 'credit_card'} onClick={() => submitCardAttempt(cardRetry)}>
                  {paymentStartingMethod === 'credit_card' ? 'Verificando…' : 'Tentar novamente com segurança'}
                </button>
              </div>
            )}
            <button type="button" className="listing-card-back" disabled={paymentStartingMethod === 'credit_card'} onClick={() => {
              setCardConfig(null)
              setCardFormReady(false)
              setCardRetry(null)
              setCardRetryNeedsAction(false)
              setPaymentError('')
            }}>
              Voltar para as formas de pagamento
            </button>
          </div>
        ) : (
          <>
            <h3 className="listing-payment-methods-title">Forma de pagamento</h3>
            <div className="listing-payment-methods">
              <button type="button" disabled={Boolean(paymentStartingMethod)} onClick={() => startPixPayment()}>
                <QrCode size={22} aria-hidden="true" />
                <span><strong>{paymentStartingMethod === 'pix' ? 'Gerando QR Code…' : 'Pagar com Pix'}</strong><small>QR Code dentro do Mora Fácil</small></span>
              </button>
              <button type="button" disabled={Boolean(paymentStartingMethod)} onClick={requestCardConfiguration}>
                <CreditCard size={22} aria-hidden="true" />
                <span><strong>{paymentStartingMethod === 'credit_card' ? 'Preparando cartão…' : 'Pagar com cartão'}</strong><small>Formulário seguro no Mora Fácil</small></span>
              </button>
            </div>
            <p className="listing-payment-integration-note">
              A assinatura será ativada apenas após a confirmação segura do pagamento pelo servidor.
            </p>
          </>
        )}

        {paymentError && <p className="listing-payment-error" role="alert">{paymentError}</p>}
        {!paymentConfirmed && (
          <div className="listing-payment-actions">
            <button type="button" onClick={onClose}>Fechar</button>
          </div>
        )}
      </section>
    </div>
  )
}

