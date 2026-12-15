import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { AttendanceService } from '../services/attendance.service';
import { CheckInDto } from '../dto/check-in.dto';
import { CheckOutDto } from '../dto/check-out.dto';
import { LocationPingDto } from '../dto/location-ping.dto';
import { AttendanceRangeQueryDto } from '../dto/attendance-range-query.dto';

@ApiTags('attendance')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('attendance')
export class AttendanceController {
  constructor(private readonly attendanceService: AttendanceService) {}

  @Post('check-in')
  @ApiOperation({ summary: "Mark today's attendance (Present / Half-day / On-site-visit)" })
  checkIn(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CheckInDto) {
    return this.attendanceService.checkIn(actor, dto);
  }

  @Post('check-out')
  @ApiOperation({ summary: "Mark today's check-out time, with the mandatory end-of-day work summary and the leads worked on" })
  checkOut(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CheckOutDto) {
    return this.attendanceService.checkOut(actor, dto);
  }

  @Post('location')
  @ApiOperation({ summary: "Record a location ping for the caller's open work day (sent ~every 20 min while the CRM is open)" })
  recordLocation(@CurrentUser() actor: AuthenticatedUser, @Body() dto: LocationPingDto) {
    return this.attendanceService.recordLocation(actor, dto);
  }

  @Get('today')
  @ApiOperation({ summary: "Get the caller's own attendance status for today" })
  getToday(@CurrentUser() actor: AuthenticatedUser) {
    return this.attendanceService.getToday(actor);
  }

  @Get('me')
  @ApiOperation({ summary: "Get the caller's own attendance history for a date range" })
  getMine(@CurrentUser() actor: AuthenticatedUser, @Query() query: AttendanceRangeQueryDto) {
    return this.attendanceService.getMyAttendance(actor, query);
  }

  @Get('team')
  @Roles(UserRole.MANAGER)
  @ApiQuery({ name: 'date', required: false, example: '2026-09-16' })
  @ApiOperation({ summary: "Manager's rollup of their team's attendance for a single day (defaults to today)" })
  getTeam(@CurrentUser() actor: AuthenticatedUser, @Query('date') date?: string) {
    return this.attendanceService.getTeamAttendanceForDate(actor, date);
  }

  @Get('org')
  @Roles(UserRole.ADMIN, UserRole.SUPER_ADMIN)
  @ApiQuery({ name: 'date', required: false, example: '2026-09-16' })
  @ApiOperation({ summary: 'Org-wide attendance rollup for a single day (Admin/Super Admin only)' })
  getOrg(@CurrentUser() actor: AuthenticatedUser, @Query('date') date?: string) {
    return this.attendanceService.getOrgAttendanceForDate(actor, date);
  }

  @Get(':employeeId')
  @ApiOperation({ summary: 'Attendance history for a specific employee (self, their Manager, or Admin)' })
  getForEmployee(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
    @Query() query: AttendanceRangeQueryDto,
  ) {
    return this.attendanceService.getEmployeeAttendance(actor, employeeId, query);
  }

  @Get(':employeeId/locations')
  @ApiQuery({ name: 'date', required: false, example: '2026-12-15' })
  @ApiOperation({ summary: "An employee's check-in point and location trail for a day (self, their Manager, or Admin)" })
  getEmployeeLocations(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('employeeId') employeeId: string,
    @Query('date') date?: string,
  ) {
    return this.attendanceService.getEmployeeLocations(actor, employeeId, date);
  }
}
