import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { DEFAULT_DESIGNATIONS } from './designations';

type Db = PrismaService | Prisma.TransactionClient;

/** Gives an organization the 8 default designations (no-op for any it already has). */
export async function seedDefaultDesignations(db: Db, organizationId: string): Promise<void> {
  await db.designation.createMany({
    data: DEFAULT_DESIGNATIONS.map((d) => ({
      organizationId,
      code: d.code,
      name: d.name,
      level: d.level,
      territory: d.territory,
      receivesLeads: d.receivesLeads,
      permissions: d.permissions,
    })),
    skipDuplicates: true,
  });
}

/** The organization's MD designation id, seeding the defaults first if they're missing. */
export async function mdDesignationId(db: Db, organizationId: string): Promise<string> {
  await seedDefaultDesignations(db, organizationId);
  const md = await db.designation.findUniqueOrThrow({
    where: { organizationId_code: { organizationId, code: 'MD' } },
    select: { id: true },
  });
  return md.id;
}
