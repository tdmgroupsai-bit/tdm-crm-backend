import { Controller, Get, Put, Body, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { TargetsService } from '../services/targets.service';
import { SetTargetDto } from '../dto/set-target.dto';

@ApiTags('targets')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('targets')
export class TargetsController {
  constructor(private readonly targetsService: TargetsService) {}

  @Put()
  @Roles(UserRole.MANAGER)
  @ApiOperation({ summary: 'Set (or update) a monthly target for a direct team member' })
  setTarget(@CurrentUser() actor: AuthenticatedUser, @Body() dto: SetTargetDto) {
    return this.targetsService.setTarget(actor, dto);
  }

  @Get('me')
  @ApiQuery({ name: 'year', required: false, example: 2026 })
  @ApiQuery({ name: 'month', required: false, example: 9 })
  @ApiOperation({ summary: "Caller's own target vs actual for a given month (defaults to current month)" })
  getMine(@CurrentUser() actor: AuthenticatedUser, @Query('year') year?: string, @Query('month') month?: string) {
    return this.targetsService.getMyProgress(actor, year ? Number(year) : undefined, month ? Number(month) : undefined);
  }

  @Get('team')
  @Roles(UserRole.MANAGER)
  @ApiQuery({ name: 'year', required: false, example: 2026 })
  @ApiQuery({ name: 'month', required: false, example: 9 })
  @ApiOperation({ summary: "Manager's rollup of their team's target vs actual for a given month" })
  getTeam(@CurrentUser() actor: AuthenticatedUser, @Query('year') year?: string, @Query('month') month?: string) {
    return this.targetsService.getTeamProgress(actor, year ? Number(year) : undefined, month ? Number(month) : undefined);
  }
}
