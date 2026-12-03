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
  console.log('🏥 ZEALTHOS 7-MODULES E2E & MULTI-CLINIC ISOLATION SUITE')
  console.log('======================================================================\n')

  server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  BASE_URL = `http://127.0.0.1:${server.address().port}`

  const stamp = Date.now()
  const passPlain = `TestPass!${stamp}`
  const passHash = await bcrypt.hash(passPlain, 10)

  const track = {
    clinics: [],
    users: [],
    practitioners: [],
    patients: [],
    appointments: [],
    formTemplates: [],
    patientForms: [],
    treatmentPlans: [],
    outcomeMeasures: [],
    progressTrends: [],
    exercises: [],
    invoices: [],
    fundingAccounts: [],
    claims: [],
    notifications: [],
    documents: [],
    healthShares: [],
  }

  const login = async (email) => {
    const r = await req('POST', '/api/auth/login', { email, password: passPlain })
    return r.json?.data?.accessToken || r.json?.data?.token || r.json?.token
  }

  try {
    // 0. Create temporary Super Admin + onboard 2 isolated clinics properly
    const saEmail = `sa-7m-${stamp}@zealthos-test.local`
    const saUser = await prisma.user.create({
      data: { email: saEmail, passwordHash: passHash, name: '7M Super Admin', role: 'SUPER_ADMIN', status: 'ACTIVE' }
    })
    track.users.push(saUser.id)
    const saToken = await login(saEmail)

    const cARes = await req('POST', '/api/super-admin/clinics', {
      name: `SevenMod Clinic A ${stamp}`,
      email: `admina-${stamp}@zealthos-test.local`,
      status: 'Active',
      tier: 'Pro',
      adminPassword: passPlain,
    }, saToken)
    const cBRes = await req('POST', '/api/super-admin/clinics', {
      name: `SevenMod Clinic B ${stamp}`,
      email: `adminb-${stamp}@zealthos-test.local`,
      status: 'Active',
      tier: 'Pro',
      adminPassword: passPlain,
    }, saToken)

    const clinicA = cARes.json?.data
    const clinicB = cBRes.json?.data
    if (clinicA?.id) track.clinics.push(clinicA.id)
    if (clinicB?.id) track.clinics.push(clinicB.id)
    if (clinicA?.adminUser?.id) track.users.push(clinicA.adminUser.id)
    if (clinicB?.adminUser?.id) track.users.push(clinicB.adminUser.id)

    const pracAUser = await prisma.user.create({
      data: { email: `praca-${stamp}@zealthos-test.local`, passwordHash: passHash, name: 'Dr. Alpha', role: 'PRACTITIONER', status: 'ACTIVE', profileData: { clinicId: clinicA.id } }
    })
    const patAUser = await prisma.user.create({
      data: { email: `pata-${stamp}@zealthos-test.local`, passwordHash: passHash, name: 'Patient Alpha', role: 'PATIENT', status: 'ACTIVE', profileData: { clinicId: clinicA.id } }
    })
    const pracBUser = await prisma.user.create({
      data: { email: `pracb-${stamp}@zealthos-test.local`, passwordHash: passHash, name: 'Dr. Beta', role: 'PRACTITIONER', status: 'ACTIVE', profileData: { clinicId: clinicB.id } }
    })
    const patBUser = await prisma.user.create({
      data: { email: `patb-${stamp}@zealthos-test.local`, passwordHash: passHash, name: 'Patient Beta', role: 'PATIENT', status: 'ACTIVE', profileData: { clinicId: clinicB.id } }
    })
    track.users.push(pracAUser.id, patAUser.id, pracBUser.id, patBUser.id)

    const pracA = await prisma.practitioner.create({
      data: { name: 'Dr. Alpha', email: pracAUser.email, specialty: 'Physiotherapy', clinicId: clinicA.id, userId: pracAUser.id }
    })
    const pracB = await prisma.practitioner.create({
      data: { name: 'Dr. Beta', email: pracBUser.email, specialty: 'Physiotherapy', clinicId: clinicB.id, userId: pracBUser.id }
    })
    track.practitioners.push(pracA.id, pracB.id)

    const patA = await prisma.patient.create({
      data: { fullName: 'Patient Alpha', email: patAUser.email, clinicId: clinicA.id, userId: patAUser.id, status: 'Active' }
    })
    const patB = await prisma.patient.create({
      data: { fullName: 'Patient Beta', email: patBUser.email, clinicId: clinicB.id, userId: patBUser.id, status: 'Active' }
    })
    track.patients.push(patA.id, patB.id)

    const tokAdminA = await login(`admina-${stamp}@zealthos-test.local`)
    const tokPracA = await login(pracAUser.email)
    let tokPatA = await login(patAUser.email)
    const tokAdminB = await login(`adminb-${stamp}@zealthos-test.local`)
    const tokPracB = await login(pracBUser.email)
    const tokPatB = await login(patBUser.email)

    assert(Boolean(tokAdminA && tokPracA && tokPatA && tokAdminB && tokPracB && tokPatB), 'All 6 test accounts logged in across Clinic A & Clinic B')

    // =========================================================================
    // 1. APPOINTMENTS MODULE
    // =========================================================================
    console.log('\n[Module 1] Appointments...')
    const apptDate = '2026-12-15'
    const cAppt = await req('POST', '/api/clinic-admin/appointments', {
      patientId: patA.id,
      patientName: patA.fullName,
      practitionerId: pracA.id,
      practitionerName: pracA.name,
      serviceName: 'Initial Physio Consult',
      date: apptDate,
      startTime: '10:00',
      endTime: '10:45',
      fee: 140
    }, tokAdminA)
    assert(cAppt.status === 200 && cAppt.json?.data?.id, 'Clinic A Admin creates appointment')
    const apptId = cAppt.json?.data?.id
    if (apptId) track.appointments.push(apptId)

    const conflictAppt = await req('POST', '/api/practitioner/appointments', {
      patientId: patA.id,
      patientName: patA.fullName,
      practitionerId: pracA.id,
      practitionerName: pracA.name,
      serviceName: 'Double Booked',
      date: apptDate,
      startTime: '10:00'
    }, tokPracA)
    assert(conflictAppt.status === 409, 'Practitioner double-booking at same date/startTime blocked with 409')

    const listApptsB = await req('GET', '/api/clinic-admin/appointments', null, tokAdminB)
    const leakedApptB = (listApptsB.json?.data || []).some(a => a.id === apptId)
    assert(!leakedApptB, 'Clinic B Admin cannot see Clinic A appointment')

    const crossResched = await req('PUT', `/api/patient/appointments/${apptId}/reschedule`, { date: '2026-12-16', time: '11:00' }, tokPatB)
    assert(crossResched.status === 403, 'Patient Beta (Clinic B) blocked (403) from rescheduling Patient Alpha appointment')

    const validResched = await req('PUT', `/api/patient/appointments/${apptId}/reschedule`, { date: '2026-12-16', time: '11:30' }, tokPatA)
    assert(validResched.status === 200 && validResched.json?.data?.date === '2026-12-16', 'Patient Alpha reschedules own appointment cleanly')

    // =========================================================================
    // 2. FORMS & QUESTIONNAIRES MODULE
    // =========================================================================
    console.log('\n[Module 2] Forms & Questionnaires...')
    const tpl = await prisma.formTemplate.create({
      data: {
        name: `Intake Form ${stamp}`,
        category: 'Intake',
        clinicId: clinicA.id,
        lastModified: new Date().toISOString().split('T')[0],
        content: JSON.stringify([
          { id: 'q1', label: 'Pain level', required: true, type: 'number' },
          { id: 'q2', label: 'Comments', required: false, type: 'text' }
        ])
      }
    })
    track.formTemplates.push(tpl.id)

    const assignFormRes = await req('POST', '/api/practitioner/forms/assign', {
      patientId: patA.id,
      templateId: tpl.id,
      dueDate: '2026-12-20',
      questions: [
        { id: 'q1', label: 'Pain level', required: true, type: 'number' },
        { id: 'q2', label: 'Comments', required: false, type: 'text' }
      ]
    }, tokPracA)
    assert((assignFormRes.status === 200 || assignFormRes.status === 201) && assignFormRes.json?.data?.id, 'Practitioner A assigns FormTemplate to Patient Alpha')
    const assignedFormId = assignFormRes.json?.data?.id
    if (assignedFormId) track.patientForms.push(assignedFormId)

    const invalidSubmit = await req('POST', `/api/patient/forms/${assignedFormId}/submit`, {
      formData: { q2: 'Skipped required q1' }
    }, tokPatA)
    assert(invalidSubmit.status === 400, 'Missing required question rejected with 400 Bad Request')

    const crossSubmit = await req('POST', `/api/patient/forms/${assignedFormId}/submit`, {
      formData: { q1: 4 }
    }, tokPatB)
    assert(crossSubmit.status === 403, 'Patient Beta blocked (403) from submitting Patient Alpha form')

    const validSubmit = await req('POST', `/api/patient/forms/${assignedFormId}/submit`, {
      formData: { q1: 3, q2: 'Feeling better' }
    }, tokPatA)
    assert(validSubmit.status === 200 && validSubmit.json?.data?.status === 'Completed', 'Patient Alpha submits form cleanly')

    const pracFormsA = await req('GET', '/api/practitioner/forms', null, tokPracA)
    const pracFormsB = await req('GET', '/api/practitioner/forms', null, tokPracB)
    assert((pracFormsA.json?.data || []).some(f => f.id === assignedFormId && f.status === 'Completed'), 'Practitioner A retrieves completed Patient Alpha form')
    assert(!(pracFormsB.json?.data || []).some(f => f.id === assignedFormId), 'Practitioner B (Clinic B) isolated from Clinic A form')

    // =========================================================================
    // 3. TREATMENT PLANS MODULE
    // =========================================================================
    console.log('\n[Module 3] Treatment Plans...')
    const createPlan = await req('POST', '/api/patient/treatment-plans', {
      patientId: patA.id,
      condition: `ACL Rehab Plan ${stamp}`,
      goals: [{ title: 'Restore 130 deg knee flexion', target: '130 deg', percent: 25 }],
      stage: 'Active',
      overallProgress: 25
    }, tokPracA)
    assert((createPlan.status === 200 || createPlan.status === 201) && createPlan.json?.data?.id, 'Practitioner A creates treatment plan for Patient Alpha')
    const planId = createPlan.json?.data?.id
    if (planId) track.treatmentPlans.push(planId)

    const crossPlanUpdate = await req('PUT', `/api/patient/treatment-plans/${planId}`, { stage: 'Completed' }, tokPracB)
    assert(crossPlanUpdate.status === 403, 'Practitioner B (Clinic B) blocked (403) from updating Clinic A treatment plan')

    const validPlanUpdate = await req('PUT', `/api/patient/treatment-plans/${planId}`, { stage: 'Completed', overallProgress: 100 }, tokPracA)
    assert(validPlanUpdate.status === 200 && validPlanUpdate.json?.data?.stage === 'Completed', 'Practitioner A updates treatment plan status cleanly')

    tokPatA = await login(patAUser.email)
    const patPlansA = await req('GET', '/api/patient/treatment-plans', null, tokPatA)
    assert((patPlansA.json?.data || []).some(p => p.id === planId && p.stage === 'Completed'), 'Treatment plan persists across patient re-login')

    // =========================================================================
    // 4. PROGRESS TRACKING / OUTCOME MEASURES MODULE
    // =========================================================================
    console.log('\n[Module 4] Progress Tracking / Outcome Measures...')
    const createMeasure = await req('POST', '/api/practitioner/outcome-measures', {
      patientId: patA.id,
      name: `KOOS Score ${stamp}`,
      type: 'Knee',
      score: '72%',
      targetGoal: '90%',
      discipline: 'Physiotherapy',
      isPublishedToPortal: true
    }, tokPracA)
    assert((createMeasure.status === 200 || createMeasure.status === 201) && createMeasure.json?.data?.id, 'Practitioner A records outcome measure')
    const measureId = createMeasure.json?.data?.id
    if (measureId) track.outcomeMeasures.push(measureId)

    const crossMeasureVis = await req('PUT', `/api/practitioner/outcome-measures/${measureId}/visibility`, { isPublishedToPortal: false }, tokPracB)
    assert(crossMeasureVis.status === 403, 'Practitioner B (Clinic B) blocked (403) from toggling Clinic A outcome measure visibility')

    const createTrend = await req('POST', '/api/patient/progress-trends', {
      patientId: patA.id,
      week: 'Week 4',
      pain: 2,
      mobility: 88,
      function: 85
    }, tokPracA)
    assert((createTrend.status === 200 || createTrend.status === 201) && createTrend.json?.data?.id, 'Progress trend recorded')
    if (createTrend.json?.data?.id) track.progressTrends.push(createTrend.json.data.id)

    const patOutcomesA = await req('GET', '/api/patient/progress-outcomes', null, tokPatA)
    const patOutcomesB = await req('GET', '/api/patient/progress-outcomes', null, tokPatB)
    assert((patOutcomesA.json?.data?.outcomeMeasures || []).some(m => m.id === measureId), 'Patient Alpha sees published outcome measure')
    assert(!(patOutcomesB.json?.data?.outcomeMeasures || []).some(m => m.id === measureId), 'Patient Beta (Clinic B) isolated from Clinic A outcome measure')

    // =========================================================================
    // 5. PRESCRIBED EXERCISES MODULE
    // =========================================================================
    console.log('\n[Module 5] Prescribed Exercises...')
    const createEx = await req('POST', '/api/practitioner/exercises', {
      patientId: patA.id,
      name: `Quad Sets ${stamp}`,
      sets: 3,
      reps: 15,
      frequency: 'Twice Daily',
      instructions: 'Hold contraction 5 seconds'
    }, tokPracA)
    assert((createEx.status === 200 || createEx.status === 201) && createEx.json?.data?.id, 'Practitioner A prescribes exercise with sets/reps/frequency')
    const exId = createEx.json?.data?.id
    if (exId) track.exercises.push(exId)

    const crossToggleEx = await req('PUT', `/api/patient/exercises/${exId}/toggle`, {}, tokPatB)
    assert(crossToggleEx.status === 403, 'Patient Beta (Clinic B) blocked (403) from toggling Patient Alpha exercise')

    const toggleEx = await req('PUT', `/api/patient/exercises/${exId}/toggle`, {}, tokPatA)
    assert(toggleEx.status === 200 && toggleEx.json?.data?.done === true, 'Patient Alpha marks exercise completed')

    const pracExB = await req('GET', '/api/practitioner/exercises', null, tokPracB)
    assert(!(pracExB.json?.data || []).some(e => e.id === exId), 'Practitioner B (Clinic B) cannot see Clinic A prescribed exercise')

    // =========================================================================
    // 6. INVOICES & FUNDING ACCOUNTS MODULE
    // =========================================================================
    console.log('\n[Module 6] Invoices & Funding Accounts...')
    const createInv = await req('POST', '/api/patient/invoices', {
      service: 'Physio Follow-up',
      practitioner: 'Dr. Alpha',
      amount: 160
    }, tokPatA)
    assert(createInv.status === 200 && createInv.json?.data?.id, 'Invoice created with clinicId & due balance')
    const invDisplayId = createInv.json?.data?.id

    const invRecord = await prisma.invoice.findFirst({ where: { displayId: invDisplayId } })
    if (invRecord) track.invoices.push(invRecord.id)
    assert(invRecord && invRecord.clinicId === clinicA.id && Number(invRecord.due) === 160, 'Invoice DB record stores clinicId and due=160')

    const createFA = await req('POST', '/api/patient/funding-accounts', {
      name: `NDIS Core ${stamp}`,
      planNumber: `NDIS-${stamp}`,
      total: 1000,
      used: 0
    }, tokPatA)
    assert((createFA.status === 200 || createFA.status === 201) && createFA.json?.data?.id, 'Funding account created')
    const faId = createFA.json?.data?.id
    if (faId) track.fundingAccounts.push(faId)

    const overClaim = await req('POST', '/api/patient/claims', {
      fundingAccountId: faId,
      amount: '1500',
      service: 'Overdraw Test'
    }, tokPatA)
    assert(overClaim.status === 400, 'Claim exceeding funding balance rejected with 400')

    const validClaim = await req('POST', '/api/patient/claims', {
      invoiceId: invRecord?.id,
      fundingAccountId: faId,
      amount: '200',
      service: 'Physio Session Claim'
    }, tokPatA)
    assert(validClaim.status === 200 && validClaim.json?.data?.id, 'Claim submitted and linked to funding account')
    if (validClaim.json?.data?.id) track.claims.push(validClaim.json.data.id)

    const updatedFA = faId ? await prisma.patientFundingAccount.findUnique({ where: { id: faId } }) : null
    assert(updatedFA && updatedFA.used === '$200.00' && updatedFA.remaining === '$800.00' && updatedFA.percent === 20, 'Funding account balance deducted atomically ($200 used / $800 remaining / 20%)')

    const crossPay = await req('POST', `/api/patient/invoices/${invRecord?.id}/pay`, {}, tokPatB)
    assert(crossPay.status === 403, 'Patient Beta blocked (403) from paying Patient Alpha invoice')

    const payRes = await req('POST', `/api/patient/invoices/${invRecord?.id}/pay`, {}, tokPatA)
    assert(payRes.status === 200 && payRes.json?.data?.status === 'Paid', 'Patient Alpha pays invoice cleanly')
    const dupPayRes = await req('POST', `/api/patient/invoices/${invRecord?.id}/pay`, {}, tokPatA)
    assert(dupPayRes.status === 400, 'Duplicate payment on already-paid invoice rejected with 400')

    // =========================================================================
    // 7. NOTIFICATIONS & DOCUMENT SHARING MODULE
    // =========================================================================
    console.log('\n[Module 7] Notifications & Document Sharing...')
    const bcastA = await req('POST', '/api/notifications/broadcast', {
      title: `Clinic A Alert ${stamp}`,
      message: 'Clinic A private broadcast',
      type: 'info',
      target: 'ALL'
    }, tokAdminA)
    assert(bcastA.status === 200 && bcastA.json?.data?.id, 'Admin A creates clinic-scoped broadcast notification')
    const notifAId = bcastA.json?.data?.id
    if (notifAId) track.notifications.push(notifAId)

    const notifsA = await req('GET', '/api/notifications', null, tokPracA)
    const notifsB = await req('GET', '/api/notifications', null, tokPracB)
    assert((notifsA.json?.data || []).some(n => n.id === notifAId), 'Practitioner A receives Clinic A broadcast')
    assert(!(notifsB.json?.data || []).some(n => n.id === notifAId), 'Practitioner B (Clinic B) does NOT receive Clinic A notification')

    const crossReadNotif = await req('PUT', `/api/notifications/${notifAId}/read`, {}, tokAdminB)
    assert(crossReadNotif.status === 403, 'Admin B (Clinic B) blocked (403) from marking Clinic A notification read')

    const crossDelNotif = await req('DELETE', `/api/notifications/${notifAId}`, null, tokAdminB)
    assert(crossDelNotif.status === 403, 'Admin B (Clinic B) blocked (403) from deleting Clinic A notification')

    const uploadDoc = await req('POST', '/api/patient/documents', {
      name: `MRI_Report_${stamp}.pdf`,
      type: 'Imaging',
      size: '1.2 MB'
    }, tokPatA)
    assert(uploadDoc.status === 200 && uploadDoc.json?.data?.id, 'Patient Alpha uploads document')
    const docId = uploadDoc.json?.data?.id
    if (docId) track.documents.push(docId)

    const crossDelDoc = await req('DELETE', `/api/patient/documents/${docId}`, null, tokPatB)
    assert(crossDelDoc.status === 403, 'Patient Beta (Clinic B) blocked (403) from deleting Patient Alpha document')

    const shareRes = await req('POST', '/api/patient/health-sharing/grant', {
      clinic: `Specialist Clinic ${stamp}`,
      practitioner: 'Dr. External Physio',
      level: 'Imaging & Notes'
    }, tokPatA)
    assert((shareRes.status === 200 || shareRes.status === 201) && shareRes.json?.data?.id, 'Patient Alpha grants document/health sharing')
    const shareId = shareRes.json?.data?.id
    if (shareId) track.healthShares.push(shareId)

    const crossRevoke = await req('DELETE', `/api/patient/health-sharing/${shareId}/revoke`, null, tokPatB)
    assert(crossRevoke.status === 403, 'Patient Beta blocked (403) from revoking Patient Alpha health share')

    const revokeShare = await req('DELETE', `/api/patient/health-sharing/${shareId}/revoke`, null, tokPatA)
    assert(revokeShare.status === 200, 'Patient Alpha revokes health share cleanly')
  } finally {
    console.log('\n🧹 Cleaning up synthetic 7-module test records...')
    await prisma.patientClaim.deleteMany({ where: { id: { in: track.claims } } }).catch(() => {})
    await prisma.patientFundingAccount.deleteMany({ where: { id: { in: track.fundingAccounts } } }).catch(() => {})
    await prisma.invoice.deleteMany({ where: { id: { in: track.invoices } } }).catch(() => {})
    await prisma.prescribedExercise.deleteMany({ where: { id: { in: track.exercises } } }).catch(() => {})
    await prisma.patientProgressTrend.deleteMany({ where: { id: { in: track.progressTrends } } }).catch(() => {})
    await prisma.patientOutcomeMeasure.deleteMany({ where: { id: { in: track.outcomeMeasures } } }).catch(() => {})
    await prisma.treatmentPlan.deleteMany({ where: { id: { in: track.treatmentPlans } } }).catch(() => {})
    await prisma.patientForm.deleteMany({ where: { id: { in: track.patientForms } } }).catch(() => {})
    await prisma.formTemplate.deleteMany({ where: { id: { in: track.formTemplates } } }).catch(() => {})
    await prisma.appointment.deleteMany({ where: { id: { in: track.appointments } } }).catch(() => {})
    await prisma.patientHealthShare.deleteMany({ where: { id: { in: track.healthShares } } }).catch(() => {})
    await prisma.document.deleteMany({ where: { id: { in: track.documents } } }).catch(() => {})
    await prisma.notification.deleteMany({ where: { clinicId: { in: track.clinics } } }).catch(() => {})
    await prisma.patient.deleteMany({ where: { id: { in: track.patients } } }).catch(() => {})
    await prisma.practitioner.deleteMany({ where: { id: { in: track.practitioners } } }).catch(() => {})
    if (prisma.userBranch) await prisma.userBranch.deleteMany({ where: { userId: { in: track.users } } }).catch(() => {})
    await prisma.user.deleteMany({ where: { id: { in: track.users } } }).catch(() => {})
    for (const cId of track.clinics) {
      await prisma.cancellationReason?.deleteMany({ where: { clinicId: cId } }).catch(() => {})
      await prisma.clientTag?.deleteMany({ where: { clinicId: cId } }).catch(() => {})
      await prisma.paymentTerm?.deleteMany({ where: { clinicId: cId } }).catch(() => {})
      await prisma.subscription?.deleteMany({ where: { clinicId: cId } }).catch(() => {})
      await prisma.branch?.deleteMany({ where: { clinicId: cId } }).catch(() => {})
    }
    await prisma.clinic.deleteMany({ where: { id: { in: track.clinics } } }).catch(() => {})
    // Also clean any leftover synthetic SevenMod test records from aborted runs
    await prisma.user.deleteMany({ where: { email: { endsWith: '@zealthos-test.local' } } }).catch(() => {})
    await prisma.clinic.deleteMany({ where: { name: { startsWith: 'SevenMod Clinic' } } }).catch(() => {})

    await prisma.$disconnect()
    if (server) server.close()
  }

  console.log('\n======================================================================')
  console.log(`7-Modules E2E Result: ${passed} passed, ${failed} failed`)
  console.log('======================================================================')
  process.exit(failed > 0 ? 1 : 0)
}

runTests().catch((err) => {
  console.error('Fatal test error:', err)
  process.exit(1)
})
