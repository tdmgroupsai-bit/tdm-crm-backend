import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { LeadSource } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { LeadsService } from '../services/leads.service';
import { CreateLeadManualDto } from '../dto/create-lead-manual.dto';
import { PortalIngestDto } from '../dto/portal-ingest.dto';
import { AssignLeadDto } from '../dto/assign-lead.dto';
import { LeadQueryDto } from '../dto/lead-querry-dto';

// Maps each external portal source to the env var holding its shared webhook secret.
const PORTAL_SECRET_ENV_KEY: Partial<Record<LeadSource, string>> = {
  [LeadSource.NINETYNINE_ACRES]: 'NINETYNINE_ACRES_WEBHOOK_SECRET',
  [LeadSource.HOUSING_COM]: 'HOUSING_COM_WEBHOOK_SECRET',
  [LeadSource.NOBROKER]: 'NOBROKER_WEBHOOK_SECRET',
};

@ApiTags('leads')
@Controller('leads')
export class LeadsController {
  constructor(
    private readonly leadsService: LeadsService,
    private readonly configService: ConfigService,
  ) {}

  @Post('manual')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Manually create a lead (e.g. a walk-in), captured by an agent or manager' })
  createManual(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreateLeadManualDto) {
    return this.leadsService.createManual(actor, dto);
  }


  private async resolveOrganizationForSource(
    source: LeadSource,
    _secret: string,
  ): Promise<{ organizationId: string }> {
    const orgId = this.configService.get<string>('DEFAULT_INGESTION_ORG_ID');
    if (orgId) {
      return { organizationId: orgId };
    }
    throw new ForbiddenException(
      'No organization could be resolved for this webhook. Configure DEFAULT_INGESTION_ORG_ID or a PlatformCredential mapping.',
    );
  }

  @Patch(':id/assign')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Manually (re)assign a lead to a specific team member' })
  assign(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: AssignLeadDto) {
    return this.leadsService.assign(actor, id, dto.assignedToId);
  }

  @Get()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'List leads scoped to the organization, filterable by source/status/date range' })
  findAll(@CurrentUser() actor: AuthenticatedUser, @Query() query: LeadQueryDto) {
    return this.leadsService.findAll(actor, query);
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth('access-token')
  @ApiOperation({ summary: 'Fetch a single lead with its full activity log' })
  findOne(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.leadsService.findOne(actor, id);
  }
}