const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

(async () => {
  const now = new Date();
  console.log('App-side "now":', now.toISOString());

  const tokens = await prisma.verificationToken.findMany({
    orderBy: { createdAt: 'desc' },
    take: 6,
    include: { user: { select: { email: true } } },
  });

  for (const t of tokens) {
    console.log({
      email: t.user?.email,
      type: t.type,
      createdAt: t.createdAt.toISOString(),
      expiresAt: t.expiresAt.toISOString(),
      consumedAt: t.consumedAt ? t.consumedAt.toISOString() : null,
      msUntilExpiry: t.expiresAt.getTime() - now.getTime(),
    });
  }

  await prisma.$disconnect();
})().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
