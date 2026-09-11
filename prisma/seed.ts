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
    },
  });

  const superAdminPasswordHash = await bcrypt.hash('SuperAdmin@123', SALT_ROUNDS);
  const superAdmin = await prisma.user.upsert({
    where: {
      organizationId_email: {
        organizationId: organization.id,
        email: 'superadmin@demorealty.com',
      },
    },
    update: {},
    create: {
      organizationId: organization.id,
      email: 'superadmin@demorealty.com',
      passwordHash: superAdminPasswordHash,
      firstName: 'Super',
      lastName: 'Admin',
      role: UserRole.SUPER_ADMIN,
    },
  });

  const adminPasswordHash = await bcrypt.hash('Admin@123', SALT_ROUNDS);
  const admin = await prisma.user.upsert({
    where: {
      organizationId_email: {
        organizationId: organization.id,
        email: 'admin@demorealty.com',
      },
    },
    update: {},
    create: {
      organizationId: organization.id,
      email: 'admin@demorealty.com',
      passwordHash: adminPasswordHash,
      firstName: 'Org',
      lastName: 'Admin',
      role: UserRole.ADMIN,
      createdById: superAdmin.id,
    },
  });

  console.log('Seed complete:');
  console.log(`  Organization: ${organization.name} (${organization.id})`);
  console.log(`  Super Admin:  superadmin@demorealty.com / SuperAdmin@123`);
  console.log(`  Admin:        admin@demorealty.com / Admin@123 (created by ${admin.createdById})`);
}

main()
  .catch((e) => {
    console.error('Seeding failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });