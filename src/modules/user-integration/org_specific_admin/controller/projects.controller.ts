import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { Roles } from '../../../../common/decorators/roles.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { ProjectsService } from '../services/projects.service';
import { CreateProjectDto } from '../dto/create-project.dto';
import { UpdateProjectDto } from '../dto/update-project.dto';
import { AssignManagerDto } from '../dto/assign-manager.dto';
import { MAX_BROCHURE_BYTES } from '../services/brochure-storage.service';

// Every role inside an organization can view projects; changing them stays Admin-only.
const ORG_MEMBER_ROLES = [UserRole.ADMIN, UserRole.MANAGER, UserRole.PRESALES, UserRole.POSTSALES, UserRole.AGENT];

@ApiTags('projects')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('projects')
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new Project within the Admin\'s organization' })
  create(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreateProjectDto) {
    return this.projectsService.createProject(actor, dto);
  }

  @Get()
  @Roles(...ORG_MEMBER_ROLES)
  @ApiOperation({ summary: 'List all Projects in the caller\'s organization (any role)' })
  findAll(@CurrentUser() actor: AuthenticatedUser) {
    return this.projectsService.findAll(actor);
  }

  @Get(':id')
  @Roles(...ORG_MEMBER_ROLES)
  @ApiOperation({ summary: 'Fetch a single Project, enforcing organization scoping (any role)' })
  findOne(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.projectsService.findOne(actor, id);
  }

  @Post(':id/brochure')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_BROCHURE_BYTES, files: 1 } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  @ApiOperation({ summary: 'Upload or replace the project brochure — PDF, JPG, PNG or WEBP, up to 50 MB' })
  uploadBrochure(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.projectsService.uploadBrochure(actor, id, file);
  }

  @Delete(':id/brochure')
  @ApiOperation({ summary: 'Remove the project brochure (its public link stops working)' })
  removeBrochure(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.projectsService.removeBrochure(actor, id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a Project\'s details' })
  update(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateProjectDto,
  ) {
    return this.projectsService.updateProject(actor, id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete a Project' })
  remove(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.projectsService.deleteProject(actor, id);
  }

  @Post(':id/managers')
  @ApiOperation({ summary: 'Assign a Manager to a Project (many-to-many)' })
  assignManager(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: AssignManagerDto,
  ) {
    return this.projectsService.assignManager(actor, id, dto);
  }

  @Get(':id/managers')
  @ApiOperation({ summary: 'List all Managers assigned to a Project' })
  listManagers(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.projectsService.listManagers(actor, id);
  }

  @Delete(':id/managers/:managerId')
  @ApiOperation({ summary: 'Unassign a Manager from a Project' })
  unassignManager(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Param('managerId') managerId: string,
  ) {
    return this.projectsService.unassignManager(actor, id, managerId);
  }
}
