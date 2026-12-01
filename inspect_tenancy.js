const prisma = require('./src/config/db');

async function main() {
  console.log('--- CLINICS ---');
  const clinics = await prisma.clinic.findMany();
  console.log(clinics.map(c => ({ id: c.id, name: c.name, email: c.email })));

  console.log('--- PATIENTS ---');
  const patients = await prisma.patient.findMany();
  console.log(patients.map(p => ({ id: p.id, name: p.name, clinicId: p.clinicId, email: p.email })));

  console.log('--- INVOICES ---');
  const invoices = await prisma.invoice.findMany();
  console.log(invoices.map(i => ({ id: i.id, invNo: i.invoiceNumber, patientName: i.patientName, clinicId: i.clinicId, amount: i.amount, due: i.due, status: i.status })));

  console.log('--- USERS (Sample/Relevant) ---');
  const users = await prisma.user.findMany({
    select: { id: true, email: true, role: true, profileData: true }
  });
  console.log(users.map(u => ({ id: u.id, email: u.email, role: u.role, clinicIdInProfile: u.profileData?.clinicId })));
}

main().catch(console.error).finally(() => process.exit(0));
