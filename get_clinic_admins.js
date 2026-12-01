const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

async function main() {
  // All Clinic Admins
  const clinicAdmins = await prisma.user.findMany({
    where: { role: 'CLINIC_ADMIN' },
    select: { name: true, email: true, status: true, createdAt: true }
  })
  console.log('\n=== CLINIC ADMINS ===')
  console.log(JSON.stringify(clinicAdmins, null, 2))

  // All Clinics
  const clinics = await prisma.clinic.findMany({
    select: { name: true, email: true, status: true, createdAt: true }
  })
  console.log('\n=== CLINICS ===')
  console.log(JSON.stringify(clinics, null, 2))
}

main()
  .catch(console.error)
  .finally(() => prisma.$disconnect())
