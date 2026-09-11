import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';

import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { Roles } from '../../../../common/decorators/roles.decorator';
import {
  CurrentUser,
  AuthenticatedUser,
} from '../../../../common/decorators/current-user.decorator';

import { LeadsService } from '../services/leads.service';
import { LeadQueryDto } from '../dto/lead-query.dto';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(
  UserRole.SUPER_ADMIN,
  UserRole.ADMIN,
  UserRole.MANAGER,
  UserRole.PRESALES,
  UserRole.POSTSALES,
  UserRole.AGENT,
)
@Controller('leads')
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  // NOTE: findAllForOrg should scope results by role internally —
  // e.g. AGENT sees only assignedToId === user.id, ADMIN/MANAGER see
  // everything in the org. Flagging this as a decision still open
  // rather than assuming it in the controller signature.
  @Get()
  findAll(@Query() query: LeadQueryDto, @CurrentUser() user: AuthenticatedUser) {
      console.log('RECEIVED QUERY:', JSON.stringify(query)); // add this
    return this.leadsService.findAllForOrg(user.organizationId, query, user);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthenticatedUser) {
      console.log('Get All Leads--------------------:'); // add this
    return this.leadsService.findOneForOrg(id, user.organizationId, user);
  }
}
