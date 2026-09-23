import { PrismaClient, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

const SALT_ROUNDS = 12;

async function main() {
  const orgName = 'Demo Realty Group';

  const organization = await prisma.organization.upsert({
    where: { id: '00000000-0000-0000-0000-000000000001' },
    update: {},
    create: {
      id: '00000000-0000-0000-0000-000000000001',
      name: orgName,
      slug: 'demo-realty-group',
      contactEmail: 'contact@demorealty.com',
      isDemo: true,
      // The demo org has no admin invite to wait on, so it is seeded already
      // verified. Organizations created through the CRM start unverified.
      isVerified: true,
      verifiedAt: new Date(),
    },
  });

  const superAdminPassword = process.env.SUPERADMIN_PASSWORD || 'superadminhumai@crm2026';
  const superAdminPasswordHash = await bcrypt.hash(superAdminPassword, SALT_ROUNDS);
  const superAdmin = await prisma.user.upsert({
    where: {
      organizationId_email: {
        organizationId: organization.id,
        email: 'superadmin@crm.tdmgroups.com',
      },
    },
    update: {
      passwordHash: superAdminPasswordHash,
    },
    create: {
      organizationId: organization.id,
      email: 'superadmin@crm.tdmgroups.com',
      passwordHash: superAdminPasswordHash,
      firstName: 'Super',
      lastName: 'Admin',
      role: UserRole.SUPER_ADMIN,
    },
  });

  console.log('Seed complete:');
  console.log(`  Organization: ${organization.name} (${organization.id})`);
  console.log(`  Super Admin:  ${superAdmin.email}`);
}

main()
  .catch((e) => {
    console.error('Seeding failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });