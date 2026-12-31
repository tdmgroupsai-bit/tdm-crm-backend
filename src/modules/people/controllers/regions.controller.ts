import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { RequirePermission } from '../../../common/access/require-permission.decorator';
import { RegionsService } from '../services/regions.service';
import { NameDto, UpdateTerritoryDto } from '../dto/people.dto';

@ApiTags('regions')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
@Controller('regions')
export class RegionsController {
  constructor(private readonly regions: RegionsService) {}

  @Get()
  @ApiOperation({ summary: 'Regions with their segments' })
  list(@CurrentUser() actor: AuthenticatedUser) {
    return this.regions.list(actor.organizationId);
  }

  @Post()
  @RequirePermission('regions.manage')
  @ApiOperation({ summary: 'Create a region (Managing Director)' })
  create(@CurrentUser() actor: AuthenticatedUser, @Body() dto: NameDto) {
    return this.regions.createRegion(actor, dto.name);
  }

  @Patch(':id')
  @RequirePermission('regions.manage')
  update(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTerritoryDto) {
    return this.regions.updateRegion(actor, id, dto);
  }

  @Post(':id/segments')
  @RequirePermission('segments.manage')
  @ApiOperation({ summary: "Create a segment in a region (Managing Director, or that region's RSH)" })
  createSegment(@CurrentUser() actor: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: NameDto) {
    return this.regions.createSegment(actor, id, dto.name);
  }

  @Patch('segments/:segmentId')
  @RequirePermission('segments.manage')
  updateSegment(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('segmentId', ParseUUIDPipe) segmentId: string,
    @Body() dto: UpdateTerritoryDto,
  ) {
    return this.regions.updateSegment(actor, segmentId, dto);
  }
}
