require('dotenv').config()
const http = require('http')
const bcrypt = require('bcryptjs')
const app = require('../app')
const prisma = require('../config/db')

let server
let BASE_URL = ''
let passed = 0
let failed = 0

function assert(cond, msg) {
  if (cond) {
    console.log(`  ✅ PASS: ${msg}`)
    passed++
  } else {
    console.error(`  ❌ FAIL: ${msg}`)
    failed++
  }
}

async function req(method, path, body = null, token = null, headers = {}) {
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
  }
  if (body) opts.body = JSON.stringify(body)
  const res = await fetch(`${BASE_URL}${path}`, opts)
  let json = null
  try {
    json = await res.json()
  } catch (_) {}
  return { status: res.status, json }
}

async function runTests() {
  console.log('======================================================================')
  console.log('🏥 ZEALTHOS MULTI-CLINIC ONBOARDING, AI, DB & ISOLATION E2E SUITE')
  console.log('======================================================================\n')

  server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  BASE_URL = `http://127.0.0.1:${server.address().port}`

  const stamp = Date.now()
  const saEmail = `sa-mc-${stamp}@zealthos-test.local`
  const clinicAEmail = `alpha-${stamp}@zealthos-test.local`
  const clinicAPassword = `AlphaPass!${stamp}`
  const pracAEmail = `dr-alpha-${stamp}@zealthos-test.local`
  const pracAPassword = `PracPass!${stamp}`
  const clinicBEmail = `beta-${stamp}@zealthos-test.local`
  const clinicBPassword = `BetaPass!${stamp}`

  const createdIds = {
    clinics: [],
    users: [],
    patients: [],
    practitioners: [],
    appointments: [],
    consultations: [],
    documents: [],
  }

  try {
    // 0. Create temporary Super Admin actor
    const saHash = await bcrypt.hash(`SuperPass!${stamp}`, 10)
    const saUser = await prisma.user.create({
      data: {
        email: saEmail,
        name: 'MC Test Super Admin',
        passwordHash: saHash,
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    })
    createdIds.users.push(saUser.id)

    const saLogin = await req('POST', '/api/auth/login', {
      email: saEmail,
      password: `SuperPass!${stamp}`,
    })
    const saToken = saLogin.json?.data?.accessToken
    assert(saLogin.status === 200 && Boolean(saToken), 'Super Admin authenticated cleanly')

    // 1. Create Clinic A via Super Admin POST /api/super-admin/clinics
    console.log('\n--- 1. Transactional Clinic Creation & Onboarding (Super Admin) ---')
    const createClinicARes = await req(
      'POST',
      '/api/super-admin/clinics',
      {
        name: `Alpha Physio Clinic ${stamp}`,
        email: clinicAEmail,
        contact: '+61 400 111 222',
        contactPerson: 'Alice Alpha',
        country: 'Australia',
        state: 'NSW',
        tier: 'Pro',
        status: 'Active',
        adminPassword: clinicAPassword,
      },
      saToken
    )

    const clinicA = createClinicARes.json?.data
    if (clinicA?.id) createdIds.clinics.push(clinicA.id)
    if (clinicA?.adminUser?.id) createdIds.users.push(clinicA.adminUser.id)

    assert(createClinicARes.status === 201 && Boolean(clinicA?.id), 'Clinic A created via /api/super-admin/clinics (201)')
    assert(Boolean(clinicA?.displayId && clinicA.displayId.startsWith('CLN-')), `Clinic A assigned unique displayId (${clinicA?.displayId})`)
    assert(Array.isArray(clinicA?.branches) && clinicA.branches.length >= 1, 'Main Branch automatically provisioned for Clinic A')
    assert(Array.isArray(clinicA?.subscriptions) && clinicA.subscriptions.length >= 1, 'Initial Subscription created for Clinic A')
    assert(clinicA?.adminUser?.email === clinicAEmail, 'Initial CLINIC_ADMIN user created and bound to Clinic A')

    // Verify UserBranch & DB defaults
    const [clinicACancels, clinicATags, clinicATerms, clinicAUserBranch] = await Promise.all([
      prisma.cancellationReason.count({ where: { clinicId: clinicA.id } }),
      prisma.clientTag.count({ where: { clinicId: clinicA.id } }),
      prisma.systemSetting.findUnique({ where: { key: `payment_terms_${clinicA.id}` } }),
      prisma.userBranch.count({ where: { userId: clinicA.adminUser.id } }),
    ])
    assert(clinicACancels >= 4, `Default cancellation reasons initialized (${clinicACancels})`)
    assert(clinicATags >= 4, `Default client tags initialized (${clinicATags})`)
    assert(Boolean(clinicATerms), 'Clinic-scoped payment_terms setting initialized')
    assert(clinicAUserBranch >= 1, 'UserBranch join link established for Clinic A admin')

    // Duplicate clinic email rejected
    const dupClinicRes = await req(
      'POST',
      '/api/super-admin/clinics',
      { name: 'Duplicate Clinic', email: clinicAEmail, tier: 'Basic' },
      saToken
    )
    assert(dupClinicRes.status === 400, `Duplicate clinic email blocked cleanly (status=${dupClinicRes.status})`)

    // 2. Create Clinic B via self-service POST /api/auth/register
    console.log('\n--- 2. Self-Service Clinic Registration (/api/auth/register) ---')
    const regBRes = await req('POST', '/api/auth/register', {
      organization: `Beta Rehab Clinic ${stamp}`,
      fullName: 'Bob Beta',
      email: clinicBEmail,
      password: clinicBPassword,
      plan: 'Enterprise',
    })
    const clinicBId = regBRes.json?.data?.clinic?.id
    const clinicBToken = regBRes.json?.data?.accessToken
    if (clinicBId) createdIds.clinics.push(clinicBId)
    if (regBRes.json?.data?.user?.id) createdIds.users.push(regBRes.json.data.user.id)

    assert(regBRes.status === 201 && Boolean(clinicBId), 'Clinic B registered via /api/auth/register (201)')
    assert(regBRes.json?.data?.user?.clinicId === clinicBId, 'Register response binds user.clinicId to Clinic B')

    // 3. New Clinic A Admin Logs In & Initializes Clinical Data
    console.log('\n--- 3. Fresh Clinic A Workflow (Login, Settings, Practitioner, Patient, Appt, Notes, Report) ---')
    const clinicALogin = await req('POST', '/api/auth/login', {
      email: clinicAEmail,
      password: clinicAPassword,
    })
    const clinicAToken = clinicALogin.json?.data?.accessToken
    assert(clinicALogin.status === 200 && clinicALogin.json?.data?.user?.clinicId === clinicA.id, 'Clinic A admin logged in and resolved own clinicId')

    // Verify Clinic A details & per-clinic settings isolation
    const detARes = await req('GET', '/api/clinic-admin/details', null, clinicAToken)
    assert(detARes.status === 200 && detARes.json?.data?.id === clinicA.id, 'Clinic A /details returns Clinic A (not Clinic #1)')

    // Update Clinic A payment terms and confirm Clinic B stays isolated
    await req('PUT', '/api/clinic-admin/settings/payment-terms', { terms: [{ id: 'custom-a', name: '45 Days Custom', days: 45, isDefault: true }] }, clinicAToken)
    const termsBRes = await req('GET', '/api/clinic-admin/settings/payment-terms', null, clinicBToken)
    assert(
      termsBRes.status === 200 && Array.isArray(termsBRes.json?.data) && !termsBRes.json.data.some((t) => t.id === 'custom-a'),
      'Clinic B payment terms unaffected by Clinic A customization'
    )

    // Update Clinic A Stripe integration config and verify Clinic B remains isolated
    await req('PUT', '/api/clinic-admin/settings/integrations/stripe', { connected: true, status: 'Configured', config: { publishableKey: 'pk_test_alpha_only' } }, clinicAToken)
    const intBRes = await req('GET', '/api/clinic-admin/settings/integrations', null, clinicBToken)
    const stripeB = (intBRes.json?.data || []).find((i) => i.id === 'stripe')
    assert(
      intBRes.status === 200 && stripeB?.config?.publishableKey !== 'pk_test_alpha_only',
      'Clinic B integrations remain completely isolated from Clinic A'
    )

    // Create Practitioner in Clinic A
    const pracARes = await req(
      'POST',
      '/api/clinic-admin/practitioners',
      {
        name: `Dr. Alpha Physio ${stamp}`,
        email: pracAEmail,
        password: pracAPassword,
        specialty: 'Physiotherapist',
      },
      clinicAToken
    )
    const pracA = pracARes.json?.data
    if (pracA?.id) createdIds.practitioners.push(pracA.id)
    if (pracA?.userId) createdIds.users.push(pracA.userId)
    assert(pracARes.status === 200 && pracA?.clinicId === clinicA.id, 'Practitioner created inside Clinic A')

    // Create Patient in Clinic A
    const patARes = await req(
      'POST',
      '/api/clinic-admin/patients',
      {
        fullName: `Alpha Patient ${stamp}`,
        email: `pat-alpha-${stamp}@zealthos-test.local`,
        phone: '+61 411 222 333',
      },
      clinicAToken
    )
    const patA = patARes.json?.data
    if (patA?.id) createdIds.patients.push(patA.id)
    if (patA?.userId) createdIds.users.push(patA.userId)
    assert(patARes.status === 200 && patA?.clinicId === clinicA.id, 'Patient created inside Clinic A')

    // Create Appointment in Clinic A
    const apptARes = await req(
      'POST',
      '/api/clinic-admin/appointments',
      {
        patientId: patA.id,
        patientName: patA.fullName,
        practitionerId: pracA.id,
        practitionerName: pracA.name,
        branchId: clinicA.branches[0].id,
        branchName: clinicA.branches[0].name,
        date: new Date().toISOString().split('T')[0],
        startTime: '10:00',
        endTime: '10:45',
      },
      clinicAToken
    )
    const apptA = apptARes.json?.data
    if (apptA?.id) createdIds.appointments.push(apptA.id)
    assert(apptARes.status === 200 && apptA?.clinicId === clinicA.id, 'Appointment created inside Clinic A')

    // Practitioner logs in & creates SOAP Consultation Note + Report Document
    const pracLogin = await req('POST', '/api/auth/login', {
      email: pracAEmail,
      password: pracAPassword,
    })
    const pracToken = pracLogin.json?.data?.accessToken
    assert(pracLogin.status === 200 && pracLogin.json?.data?.user?.clinicId === clinicA.id, 'Clinic A practitioner logged in with Clinic A context')

    const noteARes = await req(
      'POST',
      '/api/practitioner/consultations',
      {
        patientId: patA.id,
        patientName: patA.fullName,
        status: 'Completed',
        notes: 'Full physio note for Clinic A patient',
        soap: {
          subjective: 'Lower back stiffness',
          objective: 'Restricted lumbar flexion',
          assessment: 'Mechanical LBP',
          plan: 'Core stabilization',
          transcription: 'Dictated voice transcript text',
        },
      },
      pracToken
    )
    const noteA = noteARes.json?.data
    if (noteA?.id) createdIds.consultations.push(noteA.id)
    assert(noteARes.status === 201 && noteA?.clinicId === clinicA.id, 'SOAP & transcript note persisted to Clinic A')

    const docARes = await req(
      'POST',
      '/api/practitioner/documents',
      {
        name: `Alpha Report ${stamp}`,
        patientId: patA.id,
        patientName: patA.fullName,
        type: 'AI Physiotherapy Assessment Report',
        content: 'Persisted Clinical Report Body for Clinic A',
        metadata: { template: 'Initial Assessment' },
      },
      pracToken
    )
    const docA = docARes.json?.data
    if (docA?.id) createdIds.documents.push(docA.id)
    assert(docARes.status === 201 && docA?.clinicId === clinicA.id, 'Clinical Report persisted to Clinic A')

    // 4. Multi-Clinic Cross-Tenant Isolation Checks
    console.log('\n--- 4. Multi-Clinic Data & API Isolation (Clinic B cannot read or mutate Clinic A) ---')
    const [bPats, bPracs, bAppts, bDocs] = await Promise.all([
      req('GET', '/api/clinic-admin/patients', null, clinicBToken),
      req('GET', '/api/clinic-admin/practitioners', null, clinicBToken),
      req('GET', '/api/clinic-admin/appointments', null, clinicBToken),
      req('GET', '/api/clinic-admin/documents', null, clinicBToken),
    ])
    assert(!(bPats.json?.data || []).some((p) => p.id === patA.id), 'Clinic B /patients hides Clinic A patients')
    assert(!(bPracs.json?.data || []).some((p) => p.id === pracA.id), 'Clinic B /practitioners hides Clinic A practitioners')
    assert(!(bAppts.json?.data || []).some((a) => a.id === apptA.id), 'Clinic B /appointments hides Clinic A appointments')
    assert(!(bDocs.json?.data || []).some((d) => d.id === docA.id), 'Clinic B /documents hides Clinic A documents')

    // Cross-clinic write/delete attempts MUST return 403
    const crossPat = await req('GET', `/api/clinic-admin/patients/${patA.id}`, null, clinicBToken)
    const crossBranch = await req('DELETE', `/api/clinic-admin/branches/${clinicA.branches[0].id}`, null, clinicBToken)
    const crossAppt = await req('PUT', `/api/clinic-admin/appointments/${apptA.id}`, { status: 'Cancelled' }, clinicBToken)
    const crossPrac = await req('DELETE', `/api/clinic-admin/practitioners/${pracA.id}`, null, clinicBToken)
    const crossNote = await req('PUT', `/api/practitioner/consultations/${noteA.id}`, { notes: 'tamper' }, clinicBToken)
    const crossDoc = await req('GET', `/api/clinic-admin/documents/${docA.id}`, null, clinicBToken)

    assert(crossPat.status === 403, `Clinic B blocked from Clinic A patient (403, got ${crossPat.status})`)
    assert(crossBranch.status === 403, `Clinic B blocked from deleting Clinic A branch (403, got ${crossBranch.status})`)
    assert(crossAppt.status === 403, `Clinic B blocked from modifying Clinic A appointment (403, got ${crossAppt.status})`)
    assert(crossPrac.status === 403, `Clinic B blocked from deleting Clinic A practitioner (403, got ${crossPrac.status})`)
    assert(crossNote.status === 403, `Clinic B blocked from editing Clinic A note (403, got ${crossNote.status})`)
    assert(crossDoc.status === 403, `Clinic B blocked from reading Clinic A document (403, got ${crossDoc.status})`)

    // Super Admin impersonation header scoping
    const impARes = await req('GET', '/api/clinic-admin/patients', null, saToken, { 'x-clinic-id': clinicA.id })
    const impBRes = await req('GET', '/api/clinic-admin/patients', null, saToken, { 'x-clinic-id': clinicBId })
    assert(
      (impARes.json?.data || []).some((p) => p.id === patA.id) &&
        !(impBRes.json?.data || []).some((p) => p.id === patA.id),
      'Super Admin x-clinic-id scoping cleanly isolates Clinic A vs Clinic B'
    )

    // 5. New Clinic AI Context & Usage Tracking
    console.log('\n--- 5. AI Chat Handling & Per-Clinic Usage Attribution ---')
    const aiARes = await req('POST', '/api/ai/chat', { prompt: 'Summarize clinic onboarding' }, clinicAToken)
    assert(aiARes.status !== 500, `Clinic A POST /api/ai/chat never returns 500 (status=${aiARes.status})`)
    const aiLogsClinicA = await prisma.aiUsageLog.findMany({ where: { clinicId: clinicA.id } })
    const aiLogsClinicB = await prisma.aiUsageLog.findMany({ where: { clinicId: clinicBId } })
    assert(aiLogsClinicA.length >= 1, 'Clinic A AI request logged under Clinic A clinicId')
    assert(aiLogsClinicB.length === 0, 'Clinic B AI usage remains completely separate from Clinic A')

    // 6. Verify Data Survives Re-Login After Refresh
    console.log('\n--- 6. Session Re-Login Persistence Verification ---')
    await req('POST', '/api/auth/logout', { refreshToken: pracLogin.json?.data?.refreshToken }, pracToken)
    const afterLogoutMe = await req('GET', '/api/auth/me', null, pracToken)
    assert(afterLogoutMe.status === 401, 'Old token rejected after logout (401)')

    const pracReLogin = await req('POST', '/api/auth/login', { email: pracAEmail, password: pracAPassword })
    const pracNewToken = pracReLogin.json?.data?.accessToken
    const reloadedNotes = await req('GET', `/api/practitioner/consultations?patientId=${patA.id}`, null, pracNewToken)
    const reloadedDocs = await req('GET', `/api/practitioner/documents?patientId=${patA.id}`, null, pracNewToken)
    assert(
      (reloadedNotes.json?.data || []).some((n) => n.id === noteA.id && n.soap?.transcription === 'Dictated voice transcript text'),
      'SOAP note + voice transcription persists across logout/re-login'
    )
    assert(
      (reloadedDocs.json?.data || []).some((d) => d.id === docA.id && d.content === 'Persisted Clinical Report Body for Clinic A'),
      'Clinical report content persists across logout/re-login'
    )
  } finally {
    // Cleanup temporary test data without touching production records
    await prisma.aiUsageLog.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.auditLog.deleteMany({ where: { target: { contains: String(stamp) } } }).catch(() => null)
    await prisma.document.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.consultationNote.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.appointment.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.patient.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.practitioner.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.cancellationReason.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.clientTag.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.subscription.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    for (const cid of createdIds.clinics) {
      await prisma.systemSetting.deleteMany({ where: { key: `payment_terms_${cid}` } }).catch(() => null)
    }
    await prisma.userBranch.deleteMany({ where: { userId: { in: createdIds.users } } }).catch(() => null)
    await prisma.refreshToken.deleteMany({ where: { userId: { in: createdIds.users } } }).catch(() => null)
    await prisma.branch.deleteMany({ where: { clinicId: { in: createdIds.clinics } } }).catch(() => null)
    await prisma.user.deleteMany({ where: { id: { in: createdIds.users } } }).catch(() => null)
    await prisma.clinic.deleteMany({ where: { id: { in: createdIds.clinics } } }).catch(() => null)

    if (server) await new Promise((resolve) => server.close(resolve))
    await prisma.$disconnect()
  }

  console.log('\n======================================================')
  console.log(`FINAL RESULTS: ${passed} PASSED, ${failed} FAILED`)
  console.log('======================================================')
  process.exit(failed > 0 ? 1 : 0)
}

runTests().catch(async (err) => {
  console.error('Fatal test error:', err)
  if (server) await new Promise((resolve) => server.close(resolve))
  await prisma.$disconnect()
  process.exit(1)
})
