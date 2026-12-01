const prisma = require('./src/config/db');
const bcrypt = require('bcryptjs');

async function testAccounts() {
  const emails = ['sarah.jenkins@clinic.com', 'patient@zhealth.com', 'sales@zhealth.com'];
  for (const email of emails) {
    const user = await prisma.user.findFirst({
      where: { email: email.toLowerCase().trim() }
    });
    if (!user) {
      console.log(`${email}: USER NOT FOUND IN DB!`);
      continue;
    }
    const isMatch = await bcrypt.compare('Password123!', user.passwordHash);
    console.log(`${email}: Found! Role: ${user.role}, Status: ${user.status}, isMatch: ${isMatch}`);
  }
}

testAccounts().catch(console.error).finally(() => process.exit(0));
