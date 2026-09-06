import { Controller, Get, Param, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';
import { EmployeesService } from '../services/employees.service';

@ApiTags('employees')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('employees')
export class EmployeesController {
  constructor(private readonly employeesService: EmployeesService) {}

  @Get('team-summary')
  @Roles(UserRole.MANAGER)
  @ApiOperation({ summary: "Manager's view of their direct team's workload, conversions, and call metrics" })
  getTeamSummary(@CurrentUser() actor: AuthenticatedUser) {
    return this.employeesService.getTeamSummary(actor);
  }

  @Get(':id/summary')
  @ApiOperation({ summary: 'Active workload, conversions, and status breakdown for a single employee' })
  getSummary(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.employeesService.getSummary(actor, id);
  }
}
