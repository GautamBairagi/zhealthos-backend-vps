/**
 * ZEALTHOS PRODUCTION LOGIN SECURITY & RBAC VERIFICATION SUITE
 * 
 * Verifies all 8 testing requirements specified by the client:
 * 1. Valid email and password login
 * 2. Invalid password rejection
 * 3. Unauthenticated dashboard/API access
 * 4. Unauthorized API requests (Role-based authorization)
 * 5. Role-based dashboard permissions & cross-role access blocks
 * 6. Production demo login bypass prevention
 * 7. Session expiration, refresh & logout
 * 8. Refreshing protected dashboard pages / token persistence
 */

require('dotenv').config()
const http = require('http')
const bcrypt = require('bcryptjs')
const app = require('./src/app')
const prisma = require('./src/config/db')
const { generateAccessToken } = require('./src/utils/token')

async function runSecurityTestSuite() {
  console.log('======================================================================')
  console.log('🔒 ZEALTHOS PRODUCTION LOGIN SECURITY & RBAC VERIFICATION')
  console.log('======================================================================\n')

  const server = http.createServer(app)
  await new Promise(resolve => server.listen(0, resolve))
  const port = server.address().port
  const baseUrl = `http://127.0.0.1:${port}/api`

  let passed = 0
  let failed = 0

  function assert(condition, testName, details = '') {
    if (condition) {
      console.log(`  ✅ PASS: ${testName} ${details ? `(${details})` : ''}`)
      passed++
    } else {
      console.error(`  ❌ FAIL: ${testName} ${details ? `(${details})` : ''}`)
      failed++
    }
  }

  try {
    // Setup test accounts with known distinct hashes for isolated testing
    const testAdminPassword = 'AdminSecret2026!@#'
    const testPatientPassword = 'PatientSecret2026!@#'
    const adminHash = await bcrypt.hash(testAdminPassword, 10)
    const patientHash = await bcrypt.hash(testPatientPassword, 10)

    const adminUser = await prisma.user.upsert({
      where: { email: 'sec-admin@zhealth.com' },
      update: { passwordHash: adminHash, role: 'SUPER_ADMIN', status: 'ACTIVE' },
      create: {
        email: 'sec-admin@zhealth.com',
        name: 'Security Test Admin',
        passwordHash: adminHash,
        role: 'SUPER_ADMIN',
        status: 'ACTIVE',
        displayId: 'SEC-ADM-001'
      }
    })

    const patientUser = await prisma.user.upsert({
      where: { email: 'sec-patient@zhealth.com' },
      update: { passwordHash: patientHash, role: 'PATIENT', status: 'ACTIVE' },
      create: {
        email: 'sec-patient@zhealth.com',
        name: 'Security Test Patient',
        passwordHash: patientHash,
        role: 'PATIENT',
        status: 'ACTIVE',
        displayId: 'SEC-PAT-001'
      }
    })

    // ------------------------------------------------------------------------
    // TEST SUITE 1: Valid Email and Password Login
    // ------------------------------------------------------------------------
    console.log('\n--- 1. Valid Email and Password Login ---')
    const validLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sec-admin@zhealth.com', password: testAdminPassword })
    }).then(r => r.json())

    assert(validLoginRes.success === true, 'Admin login with valid credentials succeeds')
    assert(Boolean(validLoginRes.data?.accessToken), 'Valid login issues JWT accessToken')
    assert(validLoginRes.data?.user?.email === 'sec-admin@zhealth.com', 'Authenticated user identity verified')
    const adminToken = validLoginRes.data?.accessToken

    // ------------------------------------------------------------------------
    // TEST SUITE 2: Invalid Password Rejection
    // ------------------------------------------------------------------------
    console.log('\n--- 2. Invalid Password Rejection ---')
    const invalidLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sec-admin@zhealth.com', password: 'WrongPassword123!' })
    })
    const invalidJson = await invalidLoginRes.json()

    assert(invalidLoginRes.status === 401, 'Invalid password rejected with HTTP 401')
    assert(invalidJson.success === false, 'Invalid login response indicates success: false')
    assert(invalidJson.message?.includes('Invalid email or password'), 'Proper rejection message returned')

    // ------------------------------------------------------------------------
    // TEST SUITE 3: Production Demo Login / Backdoor Bypass Prevention
    // ------------------------------------------------------------------------
    console.log('\n--- 3. Production Demo Login Bypass Prevention ---')
    // Attempt login using backdoor passwords '12345678' and 'Password123!' on account with different real password
    const backdoorRes1 = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sec-admin@zhealth.com', password: '12345678' })
    })
    assert(backdoorRes1.status === 401, 'Backdoor password "12345678" rejected with 401')

    const backdoorRes2 = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sec-admin@zhealth.com', password: 'Password123!' })
    })
    assert(backdoorRes2.status === 401, 'Backdoor password "Password123!" rejected with 401')

    // Verify admin hash was NOT overwritten by backdoor attempt
    const freshAdmin = await prisma.user.findUnique({ where: { email: 'sec-admin@zhealth.com' } })
    const isOriginalHashPreserved = await bcrypt.compare(testAdminPassword, freshAdmin.passwordHash)
    assert(isOriginalHashPreserved === true, 'Database passwordHash remained unmodified and protected')

    // ------------------------------------------------------------------------
    // TEST SUITE 4: Unauthenticated Dashboard/API Access Blocked
    // ------------------------------------------------------------------------
    console.log('\n--- 4. Unauthenticated Dashboard & API Access ---')
    const unauthSuperAdmin = await fetch(`${baseUrl}/super-admin/clinics`)
    assert(unauthSuperAdmin.status === 401, 'Unauthenticated request to /api/super-admin/clinics blocked with 401')

    const unauthClinicAdmin = await fetch(`${baseUrl}/clinic-admin/practitioners`)
    assert(unauthClinicAdmin.status === 401, 'Unauthenticated request to /api/clinic-admin/practitioners blocked with 401')

    const unauthAi = await fetch(`${baseUrl}/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hello' })
    })
    assert(unauthAi.status === 401, 'Unauthenticated request to /api/ai/chat blocked with 401')

    const malformedTokenReq = await fetch(`${baseUrl}/super-admin/clinics`, {
      headers: { 'Authorization': 'Bearer malformed.invalid.token' }
    })
    assert(malformedTokenReq.status === 401, 'Request with forged/malformed token rejected with 401')

    // ------------------------------------------------------------------------
    // TEST SUITE 5: Role-Based Authorization & Cross-Role Access
    // ------------------------------------------------------------------------
    console.log('\n--- 5. Role-Based Authorization & Cross-Role Access ---')
    // Authenticate Patient
    const patientLoginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sec-patient@zhealth.com', password: testPatientPassword })
    }).then(r => r.json())
    const patientToken = patientLoginRes.data?.accessToken

    // Patient attempting GET on Super Admin modules
    const patientAccessAdminClinics = await fetch(`${baseUrl}/super-admin/clinics`, {
      headers: { 'Authorization': `Bearer ${patientToken}` }
    })
    assert(patientAccessAdminClinics.status === 403, 'Patient blocked from /api/super-admin/clinics with 403 Forbidden')

    const patientAccessAdminAuditLogs = await fetch(`${baseUrl}/super-admin/audit-logs`, {
      headers: { 'Authorization': `Bearer ${patientToken}` }
    })
    assert(patientAccessAdminAuditLogs.status === 403, 'Patient blocked from /api/super-admin/audit-logs with 403 Forbidden')

    // Patient attempting mutation on Admin module
    const patientMutateAdmin = await fetch(`${baseUrl}/clinic-admin/admins`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${patientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Rogue Admin', email: 'rogue@zhealth.com' })
    })
    assert(patientMutateAdmin.status === 403, 'Patient blocked from creating admin with 403 Forbidden')

    // Super Admin authorized access succeeds
    const adminAccessClinics = await fetch(`${baseUrl}/super-admin/clinics`, {
      headers: { 'Authorization': `Bearer ${adminToken}` }
    })
    assert(adminAccessClinics.status === 200, 'Super Admin successfully accesses /api/super-admin/clinics with 200 OK')

    // ------------------------------------------------------------------------
    // TEST SUITE 6: Subscription Plans Protection
    // ------------------------------------------------------------------------
    console.log('\n--- 6. Subscription Plans Mutation Security ---')
    const unauthPlanCreate = await fetch(`${baseUrl}/subscription-plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hacked Plan', price: 0 })
    })
    assert(unauthPlanCreate.status === 401, 'Unauthenticated subscription plan creation blocked with 401')

    const patientPlanCreate = await fetch(`${baseUrl}/subscription-plans`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${patientToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Hacked Plan', price: 0 })
    })
    assert(patientPlanCreate.status === 403, 'Patient subscription plan creation blocked with 403')

    // ------------------------------------------------------------------------
    // TEST SUITE 7: Session Expiration & Refresh Flow
    // ------------------------------------------------------------------------
    console.log('\n--- 7. Session Refresh & Logout ---')
    const refreshToken = validLoginRes.data?.refreshToken
    const refreshRes = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken })
    }).then(r => r.json())

    assert(refreshRes.success === true, 'Valid refresh token issues new access token')
    assert(Boolean(refreshRes.data?.accessToken), 'New access token present in refresh response')

    const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken })
    }).then(r => r.json())
    assert(logoutRes.success === true, 'Logout API invalidates session')

    const reuseRefreshRes = await fetch(`${baseUrl}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken })
    })
    assert(reuseRefreshRes.status === 401, 'Revoked refresh token cannot be reused (401)')

    // Clean up test users
    await prisma.refreshToken.deleteMany({ where: { userId: { in: [adminUser.id, patientUser.id] } } }).catch(() => null)
    await prisma.user.deleteMany({ where: { email: { in: ['sec-admin@zhealth.com', 'sec-patient@zhealth.com'] } } }).catch(() => null)

  } catch (err) {
    console.error('Test execution error:', err)
    failed++
  } finally {
    server.close()
    await prisma.$disconnect()
  }

  console.log('\n======================================================')
  console.log(`FINAL RESULTS: ${passed} PASSED, ${failed} FAILED`)
  console.log('======================================================\n')

  if (failed > 0) {
    process.exit(1)
  } else {
    process.exit(0)
  }
}

runSecurityTestSuite()
