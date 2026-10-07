import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { matchProjectByKeyword } from '../utils/project-keyword.util';

/** What a portal/ad-platform lead says about what it wants, most specific first. */
export interface PlatformLeadText {
  projectName?: string | null;
  propertyInterest?: string | null;
  message?: string | null;
}

/**
 * How a platform lead's project was worked out:
 *  NAME     the platform's project name is exactly a project's name
 *  KEYWORD  something the lead says contains a project's name or keyword
 */
export interface MatchedProject {
  id: string;
  name: string;
  matchedBy: 'NAME' | 'KEYWORD';
}

/**
 * Works out which project a portal/ad-platform lead is about, so it can be
 * tagged with it — and, when the organization routes platform leads
 * project-wise, handed to that project's Managers.
 */
@Injectable()
export class LeadProjectMatcherService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The platform's own project name wins when it is exactly one of ours.
   * Otherwise each thing the lead says is checked in turn — project name,
   * property interest, then the message — against every active project's
   * name and keywords (see matchProjectByKeyword), and the first that names
   * a project decides.
   */
  async matchPlatformLead(organizationId: string, text: PlatformLeadText): Promise<MatchedProject | null> {
    const projectName = text.projectName?.trim();
    if (projectName) {
      const exact = await this.prisma.project.findFirst({
        where: { organizationId, name: { equals: projectName, mode: 'insensitive' } },
        select: { id: true, name: true },
      });
      if (exact) return { ...exact, matchedBy: 'NAME' };
    }

    const said = [text.projectName, text.propertyInterest, text.message].filter((t): t is string => !!t?.trim());
    if (said.length === 0) return null;

    const projects = await this.prisma.project.findMany({
      where: { organizationId, isActive: true },
      select: { id: true, name: true, whatsappKeywords: true },
    });
    for (const sentence of said) {
      const match = matchProjectByKeyword(sentence, projects);
      if (match) return { id: match.id, name: match.name, matchedBy: 'KEYWORD' };
    }
    return null;
  }
}
