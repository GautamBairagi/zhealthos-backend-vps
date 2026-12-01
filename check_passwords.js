const prisma = require('./src/config/db');
const bcrypt = require('bcryptjs');

async function main() {
  const users = await prisma.user.findMany({
    where: {
      email: {
        in: ['admin@zhealth.com', 'jupiter@gmail.com', 'demo@gmail.com', 'practitioners@gmail.com', 'patient@zhealth.com']
      }
    },
    select: { id: true, email: true, role: true, passwordHash: true }
  });

  for (const u of users) {
    const isP123 = await bcrypt.compare('Password123!', u.passwordHash);
    const is1234 = await bcrypt.compare('12345678', u.passwordHash);
    console.log(`User: ${u.email} | Role: ${u.role} | Password123!: ${isP123} | 12345678: ${is1234}`);
  }
}

main().catch(console.error).finally(() => process.exit(0));
