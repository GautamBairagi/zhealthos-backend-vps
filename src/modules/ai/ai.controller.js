const { GoogleGenAI } = require('@google/genai')
const {
  resolveUserClinicContext,
  checkClinicAiQuota,
  recordAiUsage,
  getAiUsageSummary,
} = require('../../utils/aiUsageTracker')

const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash'

const classifyAiProviderError = (err) => {
  const rawMsg = String(err?.message || err || 'Unknown AI provider error')
  const status = Number(err?.status || err?.statusCode || err?.code || 0)
  const lower = rawMsg.toLowerCase()

  if (status === 401 || status === 403 || lower.includes('api key not valid') || lower.includes('api_key_invalid') || lower.includes('permission')) {
    return {
      httpStatus: 502,
      code: 'AI_INVALID_CREDENTIALS',
      message: 'AI provider rejected the configured credentials. Please verify GEMINI_API_KEY in the backend environment.',
    }
  }

  if (status === 429 || lower.includes('quota') || lower.includes('rate limit') || lower.includes('resource_exhausted')) {
    return {
      httpStatus: 429,
      code: 'AI_RATE_LIMITED',
      message: 'AI provider rate limit or quota exceeded. Please try again later.',
    }
  }

  return {
    httpStatus: 502,
    code: 'AI_PROVIDER_ERROR',
    message: `AI provider request failed: ${rawMsg.slice(0, 180)}`,
  }
}

const invokeGeminiWithTracking = async ({
  reqUser,
  prompt,
  history = [],
  systemInstruction,
  temperature = 0.7,
  feature = 'AI Chat',
  patientId = null,
}) => {
  const { clinicId, clinicName } = await resolveUserClinicContext(reqUser)
  const quota = await checkClinicAiQuota(clinicId)

  if (!quota.allowed) {
    const msg = quota.disabledByFeatureFlag
      ? 'AI Assistant is currently disabled for your clinic in feature settings.'
      : `Monthly AI quota reached (${quota.used}/${quota.limit} requests used). Please contact your platform administrator.`
    await recordAiUsage({
      reqUser,
      clinicId,
      clinicName,
      patientId,
      feature,
      model: DEFAULT_MODEL,
      status: 'FAILED',
      errorMessage: msg,
    })
    return {
      ok: false,
      httpStatus: quota.disabledByFeatureFlag ? 403 : 429,
      code: quota.disabledByFeatureFlag ? 'AI_FEATURE_DISABLED' : 'AI_QUOTA_EXCEEDED',
      message: msg,
    }
  }

  const apiKey = process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).trim()
  if (!apiKey) {
    const msg = 'Zealth AI service is not configured. Missing GEMINI_API_KEY in backend environment.'
    await recordAiUsage({
      reqUser,
      clinicId,
      clinicName,
      patientId,
      feature,
      model: DEFAULT_MODEL,
      status: 'FAILED',
      errorMessage: msg,
    })
    return {
      ok: false,
      httpStatus: 503,
      code: 'AI_NOT_CONFIGURED',
      message: msg,
    }
  }

  try {
    const ai = new GoogleGenAI({ apiKey })
    const formattedHistory = (Array.isArray(history) ? history : [])
      .filter((msg) => msg && (msg.text || msg.content))
      .map((msg) => ({
        role: msg.sender === 'user' || msg.role === 'user' ? 'user' : 'model',
        parts: [{ text: String(msg.text || msg.content || '') }],
      }))

    const chat = ai.chats.create({
      model: DEFAULT_MODEL,
      history: formattedHistory,
      config: {
        systemInstruction,
        temperature,
      },
    })

    const response = await chat.sendMessage({ message: String(prompt) })
    const reply = response?.text || ''
    const usageMeta = response?.usageMetadata || {}
    const promptTokens = Number(usageMeta.promptTokenCount || 0)
    const completionTokens = Number(usageMeta.candidatesTokenCount || 0)
    const totalTokens = Number(usageMeta.totalTokenCount || promptTokens + completionTokens)

    await recordAiUsage({
      reqUser,
      clinicId,
      clinicName,
      patientId,
      feature,
      model: DEFAULT_MODEL,
      promptTokens,
      completionTokens,
      totalTokens,
      status: 'SUCCESS',
    })

    return {
      ok: true,
      reply,
      model: DEFAULT_MODEL,
      usage: { promptTokens, completionTokens, totalTokens },
    }
  } catch (err) {
    const classified = classifyAiProviderError(err)
    console.error(`AI Provider Error [${feature}]:`, err?.message || err)
    await recordAiUsage({
      reqUser,
      clinicId,
      clinicName,
      patientId,
      feature,
      model: DEFAULT_MODEL,
      status: 'FAILED',
      errorMessage: err?.message || classified.message,
    })
    return {
      ok: false,
      ...classified,
    }
  }
}

const handleChat = async (req, res) => {
  try {
    const rawPrompt = req.body?.prompt ?? req.body?.message
    const history = req.body?.history || []
    const feature = req.body?.feature || 'AI Chat'
    const patientId = req.body?.patientId || null

    if (!rawPrompt || !String(rawPrompt).trim()) {
      return res.status(400).json({ success: false, message: 'Prompt is required' })
    }

    const systemInstruction = `You are Zealth AI, an advanced, professional medical clinic management assistant for the ZealthOS platform.
Your goal is to help healthcare providers, clinic admins, and staff with practice management, data insights, clinical documentation structure, and patient care workflows.
Be concise, accurate, and professional.`

    const result = await invokeGeminiWithTracking({
      reqUser: req.user,
      prompt: String(rawPrompt).trim(),
      history,
      systemInstruction,
      temperature: 0.7,
      feature,
      patientId,
    })

    if (!result.ok) {
      return res.status(result.httpStatus).json({
        success: false,
        code: result.code,
        message: result.message,
      })
    }

    return res.json({
      success: true,
      data: {
        reply: result.reply,
        model: result.model,
        usage: result.usage,
      },
    })
  } catch (error) {
    console.error('AI Controller Error:', error)
    return res.status(502).json({
      success: false,
      code: 'AI_REQUEST_FAILED',
      message: error?.message || 'Unable to process AI request.',
    })
  }
}

const formatClinicalNote = async (req, res) => {
  try {
    const { rawText, template = 'Default SOAP Template', specialty = 'Physiotherapy', patientId = null } = req.body || {}

    if (!rawText || !String(rawText).trim()) {
      return res.status(400).json({ success: false, message: 'Clinical dictation or note text is required.' })
    }

    const systemInstruction = `You are an expert allied health clinical documentation assistant specializing in ${specialty}.
Convert raw clinician dictation or shorthand into a clean, accurate "${template}" note without inventing clinical facts that were not stated.
When formatting a SOAP note, output clear sections labeled:
S: ...
O: ...
A: ...
P: ...
Keep the language concise, objective, and ready for patient health records.`

    const result = await invokeGeminiWithTracking({
      reqUser: req.user,
      prompt: `Format the following ${specialty} clinical input into "${template}":\n\n${String(rawText).trim()}`,
      systemInstruction,
      temperature: 0.3,
      feature: template.includes('SOAP') ? 'SOAP Notes' : 'Clinical Note Summarization',
      patientId,
    })

    if (!result.ok) {
      return res.status(result.httpStatus).json({
        success: false,
        code: result.code,
        message: result.message,
      })
    }

    return res.json({
      success: true,
      data: {
        formattedText: result.reply,
        template,
        specialty,
        model: result.model,
        usage: result.usage,
      },
    })
  } catch (error) {
    console.error('AI Format Note Error:', error)
    return res.status(502).json({
      success: false,
      code: 'AI_FORMAT_FAILED',
      message: error?.message || 'Unable to format clinical note.',
    })
  }
}

const generateClinicalReport = async (req, res) => {
  try {
    const {
      patientId = null,
      patientName = 'Client',
      reportType = 'Clinical Progress Report',
      specialty = 'Physiotherapist',
      fundingScheme = 'NDIS',
      tone = 'Formal Clinical',
      notesContext = '',
      outcomeMeasures = [],
      directives = '',
    } = req.body || {}

    const systemInstruction = `You are a senior allied health clinician (${specialty}) writing an official ${reportType} (${fundingScheme}) in a ${tone} register.
Use only the provided patient consultation notes and outcome measures. Never fabricate scores, attendance rates, or provider numbers; mark missing details as "Not recorded".`

    const prompt = [
      `Patient: ${patientName}`,
      `Report Type: ${reportType}`,
      `Funding Scheme: ${fundingScheme}`,
      directives ? `Clinician Directives: ${directives}` : null,
      outcomeMeasures?.length
        ? `Outcome Measures:\n${JSON.stringify(outcomeMeasures, null, 2)}`
        : 'Outcome Measures: None recorded in database.',
      notesContext ? `Clinical Notes & Session History:\n${notesContext}` : 'Clinical Notes: None provided.',
    ]
      .filter(Boolean)
      .join('\n\n')

    const result = await invokeGeminiWithTracking({
      reqUser: req.user,
      prompt,
      systemInstruction,
      temperature: 0.4,
      feature: 'Report Generation',
      patientId,
    })

    if (!result.ok) {
      return res.status(result.httpStatus).json({
        success: false,
        code: result.code,
        message: result.message,
      })
    }

    return res.json({
      success: true,
      data: {
        reportText: result.reply,
        model: result.model,
        usage: result.usage,
      },
    })
  } catch (error) {
    console.error('AI Generate Report Error:', error)
    return res.status(502).json({
      success: false,
      code: 'AI_REPORT_FAILED',
      message: error?.message || 'Unable to generate clinical report.',
    })
  }
}

const getUsageOverview = async (req, res, next) => {
  try {
    const { clinicId } = await resolveUserClinicContext(req.user)
    const isSuperAdmin = req.user?.role === 'SUPER_ADMIN'
    const summary = await getAiUsageSummary({
      clinicId: isSuperAdmin ? (req.query?.clinicId || null) : (clinicId || '__NO_CLINIC__'),
    })
    return res.json({ success: true, data: summary })
  } catch (error) {
    next(error)
  }
}

module.exports = {
  handleChat,
  formatClinicalNote,
  generateClinicalReport,
  getUsageOverview,
}
