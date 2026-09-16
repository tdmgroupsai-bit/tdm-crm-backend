import { Module } from '@nestjs/common';
import { EmployeesController } from './controllers/employees.controller';
import { AttendanceController } from './controllers/attendance.controller';
import { LeaveController } from './controllers/leave.controller';
import { TargetsController } from './controllers/targets.controller';
import { EmployeesService } from './services/employees.service';
import { AttendanceService } from './services/attendance.service';
import { LeaveService } from './services/leave.service';
import { TargetsService } from './services/targets.service';

@Module({
  controllers: [EmployeesController, AttendanceController, LeaveController, TargetsController],
  providers: [EmployeesService, AttendanceService, LeaveService, TargetsService],
  exports: [EmployeesService, AttendanceService, LeaveService, TargetsService],
})
export class EmployeeManagementModule {}
