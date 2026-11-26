import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { TargetsService } from '../services/targets.service';
import { SetTargetDto, UpdateTargetDto } from '../dto/set-target.dto';
import { AddTargetProgressDto, WarnTargetDto } from '../dto/add-target-progress.dto';

@ApiTags('targets')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('targets')
export class TargetsController {
  constructor(private readonly targetsService: TargetsService) {}

  @Put()
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({
    summary:
      "Set an employee's target for a day, week, month or custom dates (or change its value if that exact target exists) — a Manager for their direct reports, an Admin for any Manager or executive",
  })
  setTarget(@CurrentUser() actor: AuthenticatedUser, @Body() dto: SetTargetDto) {
    return this.targetsService.setTarget(actor, dto);
  }

  @Get('me')
  @ApiQuery({ name: 'from', required: false, example: '2026-11-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-11-30' })
  @ApiOperation({ summary: "Caller's own targets overlapping the date range (defaults to this month), with progress" })
  getMine(@CurrentUser() actor: AuthenticatedUser, @Query('from') from?: string, @Query('to') to?: string) {
    return this.targetsService.listMine(actor, from, to);
  }

  @Get('team')
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiQuery({ name: 'from', required: false, example: '2026-11-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-11-30' })
  @ApiOperation({
    summary:
      "Team members and their targets overlapping the date range, with progress and status (completed / not completed / in progress) — a Manager's direct reports, or every Manager and executive for an Admin",
  })
  getTeam(@CurrentUser() actor: AuthenticatedUser, @Query('from') from?: string, @Query('to') to?: string) {
    return this.targetsService.listTeam(actor, from, to);
  }

  @Get(':id')
  @ApiOperation({ summary: 'One target: progress, the day-by-day count, and the leads behind it' })
  getOne(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.targetsService.getDetail(actor, id);
  }

  @Patch(':id')
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: "Change a target's value" })
  update(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: UpdateTargetDto) {
    return this.targetsService.updateTarget(actor, id, dto);
  }

  @Delete(':id')
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Delete a target' })
  remove(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.targetsService.deleteTarget(actor, id);
  }

  @Post(':id/progress')
  @ApiOperation({
    summary:
      'Add progress to one of your own targets for today: the leads worked on (required), a note, and for Calls / Sales amount targets how many or how much',
  })
  addProgress(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: AddTargetProgressDto) {
    return this.targetsService.addProgress(actor, id, dto);
  }

  @Post(':id/warn')
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Send the employee a warning notification about this target' })
  warn(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string, @Body() dto: WarnTargetDto) {
    return this.targetsService.warn(actor, id, dto);
  }
}
