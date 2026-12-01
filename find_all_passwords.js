const prisma = require('./src/config/db');
const bcrypt = require('bcryptjs');

async function testAll() {
  const users = await prisma.user.findMany({
    select: { id: true, email: true, role: true, passwordHash: true }
  });

  const testPasswords = ['12345678', 'Password123!', 'password123', 'admin123', '123456'];

  for (const u of users) {
    let matched = null;
    for (const p of testPasswords) {
      if (await bcrypt.compare(p, u.passwordHash)) {
        matched = p;
        break;
      }
    }
    console.log(`Email: ${u.email.padEnd(35)} | Role: ${u.role.padEnd(16)} | Password: ${matched || 'UNKNOWN HASH'}`);
  }
}

testAll().catch(console.error).finally(() => process.exit(0));
