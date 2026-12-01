const prisma = require('./src/config/db');

async function main() {
  const patients = await prisma.patient.findMany({
    select: { id: true, displayId: true, fullName: true, email: true, clinicId: true, userId: true }
  });
  console.log('PATIENTS IN DB:');
  console.table(patients);
}

main().catch(console.error).finally(() => process.exit(0));
