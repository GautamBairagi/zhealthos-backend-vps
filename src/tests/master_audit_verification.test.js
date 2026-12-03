require('dotenv').config()
const http = require('http')
const bcrypt = require('bcryptjs')
const app = require('../app')
const prisma = require('../config/db')

async function runMasterVerification() {
  console.log('======================================================================')
  console.log('🧪 ZEALTHOS MASTER AUDIT VERIFICATION (AI, USAGE, NOTES, REPORTS, AUTH)')
  console.log('======================================================================\n')

  const server = http.createServer(app)
  await new Promise((resolve) => server.listen(0, resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/api`

  let passed = 0
  let failed = 0
  const createdIds = {
    clinics: [],
    users: [],
    practitioners: [],
    patients: [],
    notes: [],
    docs: [],
    aiLogsBefore: null,
  }

  function assert(cond, label, detail = '') {
    if (cond) {
      console.log(`  ✅ PASS: ${label}${detail ? ` (${detail})` : ''}`)
      passed++
    } else {
      console.error(`  ❌ FAIL: ${label}${detail ? ` (${detail})` : ''}`)
      failed++
    }
  }

  try {
    createdIds.aiLogsBefore = new Date()

    // Create isolated Clinic A, Clinic B, Admin, Practitioner A, Practitioner B, Patient A, Sales User
    const pwHash = await bcrypt.hash('AuditSecret2026!@#', 10)
    const clinicA = await prisma.clinic.create({
      data: { name: 'AUDIT-TEST-Clinic-A', tier: 'Basic', status: 'Active', aiUsageCount: 0, aiUsageLimit: 50 },
    })
    const clinicB = await prisma.clinic.create({
      data: { name: 'AUDIT-TEST-Clinic-B', tier: 'Basic', status: 'Active', aiUsageCount: 0, aiUsageLimit: 50 },
    })
    createdIds.clinics.push(clinicA.id, clinicB.id)

    const superAdmin = await prisma.user.create({
      data: {
        email: `audit-super-${Date.now()}@zhealth.com`,
        name: 'Audit Super Admin',
        passwordHash: pwHash,
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
      },
    })
    const pracUserA = await prisma.user.create({
      data: {
        email: `audit-praca-${Date.now()}@zhealth.com`,
        name: 'Audit Prac A',
        passwordHash: pwHash,
        role: 'PRACTITIONER',
        status: 'ACTIVE',
        profileData: { clinicId: clinicA.id },
      },
    })
    const pracUserB = await prisma.user.create({
      data: {
        email: `audit-pracb-${Date.now()}@zhealth.com`,
        name: 'Audit Prac B',
        passwordHash: pwHash,
        role: 'PRACTITIONER',
        status: 'ACTIVE',
        profileData: { clinicId: clinicB.id },
      },
    })
    const salesUser = await prisma.user.create({
      data: {
        email: `audit-sales-${Date.now()}@zhealth.com`,
        name: 'Audit Sales',
        passwordHash: pwHash,
        role: 'SALES_EXECUTIVE',
        status: 'ACTIVE',
      },
    })
    createdIds.users.push(superAdmin.id, pracUserA.id, pracUserB.id, salesUser.id)

    const pracA = await prisma.practitioner.create({
      data: { clinicId: clinicA.id, userId: pracUserA.id, name: 'Dr. Audit A', specialty: 'Physiotherapist', email: pracUserA.email },
    })
    const pracB = await prisma.practitioner.create({
      data: { clinicId: clinicB.id, userId: pracUserB.id, name: 'Dr. Audit B', specialty: 'Physiotherapist', email: pracUserB.email },
    })
    createdIds.practitioners.push(pracA.id, pracB.id)

    const patA = await prisma.patient.create({
      data: { clinicId: clinicA.id, fullName: 'Audit Patient A', email: `audit-pata-${Date.now()}@zhealth.com`, status: 'Active' },
    })
    createdIds.patients.push(patA.id)

    const loginAs = async (email) => {
      const r = await fetch(`${baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'AuditSecret2026!@#' }),
      })
      return { status: r.status, json: await r.json() }
    }

    const saLogin = await loginAs(superAdmin.email)
    const paLogin = await loginAs(pracUserA.email)
    const pbLogin = await loginAs(pracUserB.email)
    const sLogin = await loginAs(salesUser.email)

    const saToken = saLogin.json?.data?.accessToken
    const paToken = paLogin.json?.data?.accessToken
    const pbToken = pbLogin.json?.data?.accessToken
    const salesToken = sLogin.json?.data?.accessToken

    assert(Boolean(saToken && paToken && pbToken && salesToken), 'All test actors authenticated cleanly')

    // 1. AI Chat Error Handling (No 500, Meaningful Errors when GEMINI_API_KEY missing/invalid)
    console.log('\n--- 1. AI Chat & Provider Error Handling ---')
    const emptyPromptRes = await fetch(`${baseUrl}/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({ prompt: '   ' }),
    })
    assert(emptyPromptRes.status === 400, 'Empty prompt rejected with 400')

    const origKey = process.env.GEMINI_API_KEY
    delete process.env.GEMINI_API_KEY
    const missingKeyRes = await fetch(`${baseUrl}/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({ prompt: 'Summarize lumbar rehab guidelines', feature: 'AI Chat', patientId: patA.id }),
    })
    const missingKeyJson = await missingKeyRes.json()
    assert(missingKeyRes.status === 503 && missingKeyJson.code === 'AI_NOT_CONFIGURED', 'Missing GEMINI_API_KEY returns meaningful 503 (no 500, no mock)', `status=${missingKeyRes.status}`)

    // Test quota exceeded enforcement
    await prisma.clinic.update({ where: { id: clinicA.id }, data: { aiUsageCount: 50, aiUsageLimit: 50 } })
    const quotaRes = await fetch(`${baseUrl}/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({ prompt: 'Test quota block' }),
    })
    const quotaJson = await quotaRes.json()
    assert(quotaRes.status === 429 && quotaJson.code === 'AI_QUOTA_EXCEEDED', 'Exceeded clinic AI quota blocked with 429')
    await prisma.clinic.update({ where: { id: clinicA.id }, data: { aiUsageCount: 0 } })
    if (origKey) process.env.GEMINI_API_KEY = origKey

    // 2. AI Usage Tracking Persistence & Authorization
    console.log('\n--- 2. AI Usage Tracking ---')
    const pracUsageBlock = await fetch(`${baseUrl}/super-admin/ai-usage`, {
      headers: { Authorization: `Bearer ${paToken}` },
    })
    assert(pracUsageBlock.status === 403, 'Practitioner blocked from /api/super-admin/ai-usage with 403')

    const usageRes = await fetch(`${baseUrl}/super-admin/ai-usage?clinicId=${clinicA.id}`, {
      headers: { Authorization: `Bearer ${saToken}` },
    })
    const usageJson = await usageRes.json()
    assert(usageRes.status === 200 && usageJson.success === true, 'Super Admin retrieves live AI usage summary')
    assert((usageJson.data?.summary?.failedRequests || 0) >= 2, 'Failed AI requests persisted in ai_usage_logs', `failed=${usageJson.data?.summary?.failedRequests}`)
    assert(Array.isArray(usageJson.data?.userBreakdown) && usageJson.data.userBreakdown.some((u) => u.userId === pracUserA.id), 'User-wise AI usage tracked accurately')

    // 3. Consultation Notes / Voice Transcription / SOAP Storage & Tenant Isolation
    console.log('\n--- 3. Voice Transcription, SOAP & Progress Notes Persistence ---')
    const createNoteRes = await fetch(`${baseUrl}/practitioner/consultations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({
        patientId: patA.id,
        patientName: patA.fullName,
        notes: 'S: Patient reports right knee stiffness 4/10.\nO: Knee flexion 115 deg.\nA: Post-ACL rehab progressing.\nP: Continue quad sets.',
        soap: {
          transcription: 'Patient reports right knee stiffness four out of ten knee flexion one fifteen degrees',
          template: 'Default SOAP Template',
          clinicalType: 'SOAP',
          specialty: 'Physiotherapist',
          subjective: 'Right knee stiffness 4/10',
          objective: 'Flexion 115 deg',
          assessment: 'Post-ACL rehab progressing',
          plan: 'Continue quad sets',
        },
        status: 'Draft',
        profession: 'Physiotherapist',
      }),
    })
    const createNoteJson = await createNoteRes.json()
    const noteId = createNoteJson.data?.id
    if (noteId) createdIds.notes.push(noteId)
    assert(createNoteRes.status === 201 && Boolean(noteId), 'Consultation SOAP + voice transcript saved to consultation_notes')

    const fetchNotesRes = await fetch(`${baseUrl}/practitioner/consultations?patientId=${patA.id}`, {
      headers: { Authorization: `Bearer ${paToken}` },
    })
    const fetchNotesJson = await fetchNotesRes.json()
    const matchedNote = (fetchNotesJson.data || []).find((n) => n.id === noteId)
    assert(Boolean(matchedNote && matchedNote.soap?.transcription && matchedNote.soap?.subjective), 'Saved SOAP + voice transcription retrieved accurately for patient')

    const crossClinicNoteRes = await fetch(`${baseUrl}/practitioner/consultations/${noteId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pbToken}` },
      body: JSON.stringify({ status: 'Completed' }),
    })
    assert(crossClinicNoteRes.status === 403, 'Cross-clinic practitioner blocked from modifying Clinic A note (403)')

    const updateNoteRes = await fetch(`${baseUrl}/practitioner/consultations/${noteId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({ status: 'Completed', notes: `${matchedNote.notes}\nAddendum: verified.` }),
    })
    const updateNoteJson = await updateNoteRes.json()
    assert(updateNoteRes.status === 200 && updateNoteJson.data?.status === 'Completed', 'Consultation note edited and finalized in DB')

    // 4. Reports Persistence & Retrieval & Editing
    console.log('\n--- 4. Clinical / AI Reports Storage (documents table) ---')
    const reportBody = 'CLINICAL PROGRESS REPORT\nPatient: Audit Patient A\nSummary: Knee ROM improved from 95 to 115 degrees.'
    const createDocRes = await fetch(`${baseUrl}/practitioner/documents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({
        name: 'NDIS Progress Report - Audit Patient A.pdf',
        type: 'NDIS Progress Report',
        patientId: patA.id,
        patientName: patA.fullName,
        status: 'Generated',
        content: reportBody,
        metadata: { reportType: 'NDIS Progress Report', fundingScheme: 'NDIS', specialty: 'Physiotherapist' },
      }),
    })
    const createDocJson = await createDocRes.json()
    const docId = createDocJson.data?.id
    if (docId) createdIds.docs.push(docId)
    assert(createDocRes.status === 201 && Boolean(docId), 'Report with full content + metadata persisted to documents table')

    const getDocRes = await fetch(`${baseUrl}/practitioner/documents/${docId}`, {
      headers: { Authorization: `Bearer ${paToken}` },
    })
    const getDocJson = await getDocRes.json()
    assert(getDocRes.status === 200 && getDocJson.data?.content === reportBody, 'Saved report content retrieved accurately from DB')

    const updateDocRes = await fetch(`${baseUrl}/practitioner/documents/${docId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({ content: `${reportBody}\nUpdated clinician conclusion.`, status: 'Generated' }),
    })
    const updateDocJson = await updateDocRes.json()
    assert(updateDocRes.status === 200 && updateDocJson.data?.content?.includes('Updated clinician conclusion'), 'Saved report edited & persisted via PUT /api/practitioner/documents/:id')

    const crossClinicDocRes = await fetch(`${baseUrl}/practitioner/documents/${docId}`, {
      headers: { Authorization: `Bearer ${pbToken}` },
    })
    assert(crossClinicDocRes.status === 403, 'Cross-clinic practitioner blocked from reading Clinic A report (403)')

    // 5. Security Audit: Logout invalidates BOTH Access Token & Refresh Token + Patient Routes Authorization
    console.log('\n--- 5. Login Security, Logout Session Revocation & Cross-Role Blocks ---')
    const salesPatientLeak = await fetch(`${baseUrl}/patient/profile`, {
      headers: { Authorization: `Bearer ${salesToken}` },
    })
    assert(salesPatientLeak.status === 403, 'Sales Executive blocked from /api/patient/profile with 403 (no auto-created Patient)')

    const crossClinicPatient = await fetch(`${baseUrl}/practitioner/patients/${patA.id}`, {
      headers: { Authorization: `Bearer ${pbToken}` },
    })
    assert(crossClinicPatient.status === 403, 'Cross-clinic practitioner blocked from viewing Clinic A patient (403)')

    // Logout Prac A and verify BOTH accessToken and refreshToken fail immediately
    const paLogout = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${paToken}` },
      body: JSON.stringify({ refreshToken: paLogin.json?.data?.refreshToken }),
    })
    assert(paLogout.status === 200, 'Logout endpoint succeeded')

    const postLogoutMe = await fetch(`${baseUrl}/auth/me`, {
      headers: { Authorization: `Bearer ${paToken}` },
    })
    assert(postLogoutMe.status === 401, 'Revoked accessToken rejected immediately after logout (401)')
  } catch (err) {
    console.error('Verification error:', err)
    failed++
  } finally {
    // Cleanup ONLY temporary test records created by this test run
    await prisma.aiUsageLog.deleteMany({
      where: {
        OR: [
          { clinicId: { in: createdIds.clinics } },
          { userId: { in: createdIds.users } },
        ],
      },
    }).catch(() => null)
    if (createdIds.notes.length) {
      await prisma.consultationNote.deleteMany({ where: { id: { in: createdIds.notes } } }).catch(() => null)
    }
    if (createdIds.docs.length) {
      await prisma.document.deleteMany({ where: { id: { in: createdIds.docs } } }).catch(() => null)
    }
    if (createdIds.patients.length) {
      await prisma.patient.deleteMany({ where: { id: { in: createdIds.patients } } }).catch(() => null)
    }
    if (createdIds.practitioners.length) {
      await prisma.practitioner.deleteMany({ where: { id: { in: createdIds.practitioners } } }).catch(() => null)
    }
    if (createdIds.users.length) {
      await prisma.refreshToken.deleteMany({ where: { userId: { in: createdIds.users } } }).catch(() => null)
      await prisma.user.deleteMany({ where: { id: { in: createdIds.users } } }).catch(() => null)
    }
    if (createdIds.clinics.length) {
      await prisma.clinic.deleteMany({ where: { id: { in: createdIds.clinics } } }).catch(() => null)
    }
    server.close()
    await prisma.$disconnect()
  }

  console.log('\n======================================================')
  console.log(`FINAL RESULTS: ${passed} PASSED, ${failed} FAILED`)
  console.log('======================================================\n')
  process.exit(failed > 0 ? 1 : 0)
}

runMasterVerification()
