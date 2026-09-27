import { Controller, Get, Param, ParseUUIDPipe, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ProjectsService } from '../services/projects.service';

/** `attachment`/`inline` header value that survives non-ASCII file names. */
function contentDisposition(type: 'inline' | 'attachment', fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * Project brochures by their public link. Deliberately unauthenticated:
 * CRM users send this link to customers over WhatsApp. The token is an
 * unguessable random id, separate from the project id.
 */
@ApiTags('public')
@Controller('public/brochures')
export class PublicBrochuresController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get(':token')
  @ApiOperation({ summary: 'Open a project brochure from its shareable link (no login)' })
  async open(
    @Param('token', new ParseUUIDPipe()) token: string,
    @Query('download') download: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const brochure = await this.projectsService.openPublicBrochure(token);

    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
    });

    return new StreamableFile(brochure.stream, {
      type: brochure.mimeType,
      length: brochure.size,
      disposition: contentDisposition(download ? 'attachment' : 'inline', brochure.fileName),
    });
  }
}
