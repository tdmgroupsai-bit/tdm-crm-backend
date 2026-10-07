import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { WhatsAppAdSourceService } from '../services/whatsapp-ad-source.service';
import { MapAdSourceDto } from '../dto/map-ad-source.dto';

// Which project each Click-to-WhatsApp ad advertises — Admin/Super Admin
// only, like the rest of the organization's WhatsApp setup.
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
@Controller('whatsapp/ad-sources')
export class WhatsAppAdSourcesController {
  constructor(private readonly adSources: WhatsAppAdSourceService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.adSources.list(user);
  }

  // Also hands out the leads that were waiting on this ad being mapped.
  @Patch(':id')
  map(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: MapAdSourceDto,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.adSources.mapToProject(user, id, dto);
  }
}
