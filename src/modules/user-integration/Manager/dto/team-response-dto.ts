// Shapes the outward-facing response so consumers of this API see
// `userId` on each project assignment, even though the underlying
// Prisma/DB column is still `managerId`. Purely a response-shaping
// concern — no schema or query changes involved.
//
// These are `interface`s, not `class`es: this file only describes a
// return-type shape and is never instantiated with `new`, so it avoids
// TypeScript's strictPropertyInitialization requirement that classes
// with typed-but-uninitialized fields would otherwise trigger.
export interface ProjectAssignmentResponseDto {
  id: string;
  projectId: string;
  userId: string;
  assignedById: string | null;
  assignedAt: Date;
  project?: {
    id: string;
    name: string;
    location: string | null;
    [key: string]: unknown;
  };
}

export interface TeamMemberResponseDto {
  id: string;
  organizationId: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  isActive: boolean;
  managerId: string | null; // the real "who manages this person" field — unrelated to the rename above
  projectAssignments: ProjectAssignmentResponseDto[];
  createdAt: Date;
  updatedAt: Date;
  /**
   * Present on create responses only: whether the invite email actually left
   * the server, and why not when it didn't. The member is created either way.
   */
  emailDelivery?: { sent: boolean; error?: string };
  [key: string]: unknown; // permits passing through any other User fields untouched
}