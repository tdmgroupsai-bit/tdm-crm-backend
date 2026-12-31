import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../common/guards/roles.guard';
import { RequirePermission } from '../../../../common/access/require-permission.decorator';
import { CurrentUser, AuthenticatedUser } from '../../../../common/decorators/current-user.decorator';
import { UsersService } from '../services/users.service';
import { CreateUserDto } from '../dto/create-user.dto';
import { DeleteUserDto } from '../dto/delete-user.dto';

@ApiTags('users')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  @Post()
  @RequirePermission('users.manage')
  @ApiOperation({
    summary:
      'Legacy: add a person by role (MANAGER → SSH, AGENT/PRESALES/POSTSALES → SE) under managerId or the caller — prefer POST /people',
  })
  create(@CurrentUser() actor: AuthenticatedUser, @Body() dto: CreateUserDto) {
    return this.usersService.createUser(actor, dto);
  }

  @Get()
  @RequirePermission('users.manage', 'team.view')
  @ApiOperation({ summary: "List everyone below the caller (the whole org for the MD / a system admin)" })
  @ApiQuery({ name: 'deleted', required: false, description: '"true" lists deleted (archived) accounts instead — MD / system admin only' })
  findAll(@CurrentUser() actor: AuthenticatedUser, @Query('deleted') deleted?: string) {
    return this.usersService.findAll(actor, deleted === 'true');
  }

  @Get(':id')
  @ApiOperation({ summary: 'Fetch a single user: yourself, your manager, or someone in your team' })
  findOne(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.usersService.findOne(actor, id);
  }

  @Patch(':id/deactivate')
  @RequirePermission('users.move')
  @ApiOperation({ summary: 'Deactivate someone in your team — open leads round-robin across their manager\'s team' })
  deactivate(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.usersService.deactivate(actor, id);
  }

  @Patch(':id/reactivate')
  @RequirePermission('users.move')
  @ApiOperation({ summary: 'Reactivate a deactivated user account' })
  reactivate(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.usersService.reactivate(actor, id);
  }

  @Get(':id/deletion-impact')
  @RequirePermission('users.move')
  @ApiOperation({ summary: 'What deleting this user would hand over (open leads, tasks, team) and who can take it' })
  deletionImpact(@CurrentUser() actor: AuthenticatedUser, @Param('id') id: string) {
    return this.usersService.getDeletionImpact(actor, id);
  }

  @Delete(':id')
  @RequirePermission('users.move')
  @ApiOperation({
    summary: 'Delete a user — hands over their open work, archives the account and frees the email for re-use',
  })
  remove(
    @CurrentUser() actor: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: DeleteUserDto,
  ) {
    return this.usersService.deleteUser(actor, id, dto);
  }
}
