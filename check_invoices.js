require('dotenv').config()
const prisma = require('./src/config/db')

async function main() {
  const clinics = await prisma.clinic.findMany({ select: { id: true, name: true, displayId: true, email: true } })
  console.log('=== CLINICS ===')
  console.log(JSON.stringify(clinics, null, 2))

  const invoices = await prisma.invoice.findMany({
    select: { id: true, displayId: true, clinicId: true, amount: true, due: true, status: true, patientName: true }
  })
  console.log('=== INVOICES ===')
  console.log(JSON.stringify(invoices, null, 2))

  const users = await prisma.user.findMany({
    where: { role: 'CLINIC_ADMIN' },
    select: { id: true, email: true, name: true, role: true, profileData: true }
  })
  console.log('=== CLINIC ADMIN USERS ===')
  console.log(JSON.stringify(users, null, 2))
}

main().catch(console.error).finally(() => prisma.$disconnect())
