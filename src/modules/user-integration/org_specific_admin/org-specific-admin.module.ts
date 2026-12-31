import { Module } from '@nestjs/common';
import { ProjectsController } from './controller/projects.controller';
import { ManagersController} from './controller/managers.controller';
import { PublicBrochuresController } from './controller/public-brochures.controller';
import { ProjectsService } from './services/projects.service';
import { ManagersService } from './services/managers.service';
import { BrochureStorageService } from './services/brochure-storage.service';
import { PeopleModule } from '../../people/people.module';

@Module({
  // The old /managers endpoints are wrappers over adding / deactivating people.
  imports: [PeopleModule],
  controllers: [ProjectsController , ManagersController, PublicBrochuresController],
  providers: [ProjectsService, ManagersService, BrochureStorageService],
  exports: [ProjectsService, ManagersService],
})
export class OrgSpecificAdminModule {}
