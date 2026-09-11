import { Module } from '@nestjs/common';
import { ProjectsController } from './controller/projects.controller'; 
import { ManagersController} from './controller/managers.controller'; 
import { ProjectsService } from './services/projects.service';
import { ManagersService } from './services/managers.service';

@Module({
  controllers: [ProjectsController , ManagersController],
  providers: [ProjectsService, ManagersService],
  exports: [ProjectsService, ManagersService],
})
export class OrgSpecificAdminModule {}
